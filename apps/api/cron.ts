import { writeError, writeLog } from "./log";
import db, { requireRow } from "./db";
import { execInContainer, killExec } from "./docker";
import { getDrainState, isActive as isDrainActive } from "./drain";
import { TailBuffer } from "./output-cap";
import { requireLiveContainer } from "./status-reconciler";

type CronStopOutcome = { ok: boolean; live_remaining: number; message: string };
type ActiveCron = {
  controller: AbortController;
  execId: string;
  stopOutcome?: Promise<CronStopOutcome>;
};
export const activeRuns = new Map<number, ActiveCron>();

type CronRow = {
  id: number;
  project_id: number;
  name: string;
  schedule: string;
  command: string;
  timeout_ms: number;
  enabled: number;
};

type ProjectRow = {
  id: number;
  container_id: string | null;
  status: string;
};

function matchesCron(schedule: string, date: Date): boolean {
  const parts = schedule.trim().split(/\s+/);
  if (parts.length !== 5) return false;

  const [minPat, hourPat, domPat, monPat, dowPat] = parts;
  if (
    minPat === undefined ||
    hourPat === undefined ||
    domPat === undefined ||
    monPat === undefined ||
    dowPat === undefined
  ) {
    return false;
  }
  const minute = date.getMinutes();
  const hour = date.getHours();
  const dom = date.getDate();
  const month = date.getMonth() + 1;
  const dow = date.getDay();

  return (
    matchField(minPat, minute, 0, 59) &&
    matchField(hourPat, hour, 0, 23) &&
    matchField(domPat, dom, 1, 31) &&
    matchField(monPat, month, 1, 12) &&
    matchField(dowPat, dow, 0, 6)
  );
}

function matchField(pattern: string, value: number, _min: number, _max: number): boolean {
  if (pattern === "*") return true;

  for (const part of pattern.split(",")) {
    const [rangePart, stepStr] = part.split("/");
    if (rangePart === undefined) continue;
    const step = stepStr ? Number(stepStr) : 1;

    if (rangePart === "*") {
      if (value % step === 0) return true;
      continue;
    }

    if (rangePart.includes("-")) {
      const [a, b] = rangePart.split("-").map(Number);
      if (a === undefined || b === undefined) continue;
      if (value >= a && value <= b && (value - a) % step === 0) return true;
      continue;
    }

    if (Number(rangePart) === value) return true;
  }

  return false;
}

let tickRunning = false;

async function tick() {
  if (tickRunning) return;
  tickRunning = true;
  try {
    await tickInner();
  } finally {
    tickRunning = false;
  }
}

export async function tickInner() {
  const now = new Date();
  const crons = db
    .query<CronRow, import("bun:sqlite").SQLQueryBindings[]>(
      "SELECT * FROM crons WHERE enabled = 1",
    )
    .all();

  const drain = getDrainState();
  const drainActive = isDrainActive(drain);

  for (const cron of crons) {
    if (!matchesCron(cron.schedule, now)) continue;

    if (drainActive) {
      const nowMs = Date.now();
      db.query(
        `INSERT INTO runs (cron_id, project_id, started_at, started_at_ms,
                           finished_at, finished_at_ms, exit_code,
                           stderr, duration_ms)
         VALUES (?, ?, datetime('now'), ?, datetime('now'), ?, -1, ?, 0)`,
      ).run(
        cron.id,
        cron.project_id,
        nowMs,
        nowMs,
        `cron skipped: skipped due to drain (${drain.reason ?? "no reason"})`,
      );
      writeLog(`[cron] skipped cron=${cron.id} reason=drain`);
      continue;
    }

    const project = db
      .query<ProjectRow, import("bun:sqlite").SQLQueryBindings[]>(
        "SELECT id, container_id, status FROM projects WHERE id = ?",
      )
      .get(cron.project_id);
    if (!project) continue;

    const live = await requireLiveContainer(project);
    if (!live.ok) {
      const reason =
        live.reason === "not_running"
          ? `container is ${live.live_status}`
          : live.reason === "docker_error"
            ? `Docker unreachable: ${live.message}`
            : live.reason;

      const nowMs = Date.now();
      db.query(
        `INSERT INTO runs (cron_id, project_id, started_at, started_at_ms,
                           finished_at, finished_at_ms, exit_code,
                           stderr, duration_ms)
         VALUES (?, ?, datetime('now'), ?, datetime('now'), ?, -1, ?, 0)`,
      ).run(cron.id, cron.project_id, nowMs, nowMs, `cron skipped: ${reason}`);
      writeLog(`[cron] skipped cron=${cron.id} reason=${reason}`);
      continue;
    }

    if (!project.container_id) continue;
    runCron(cron, project.container_id).catch((e: unknown) => {
      writeError(`[cron] run failed cron=${cron.id}:`, e);
    });
  }
}

export async function runCron(
  cron: CronRow,
  containerId: string,
  execute: typeof execInContainer = execInContainer,
) {
  await startCron(cron, containerId, execute).completion;
}

export function startCron(
  cron: CronRow,
  containerId: string,
  execute: typeof execInContainer = execInContainer,
): { runId: number; completion: Promise<void> } {
  const start = Date.now();
  const startedAt = new Date(start).toISOString();
  const run = requireRow(
    db
      .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
        `INSERT INTO runs (cron_id, project_id, started_at, started_at_ms)
       VALUES (?, ?, ?, ?) RETURNING id`,
      )
      .get(cron.id, cron.project_id, startedAt, start),
  );

  const controller = new AbortController();
  const entry: ActiveCron = { controller, execId: "" };
  activeRuns.set(run.id, entry);

  const stdout = new TailBuffer();
  const stderr = new TailBuffer();
  const finalize = (exitCode: number, out: string, err: string): void => {
    if (out) stdout.appendBytes(Buffer.from(out));
    if (err) {
      const captured = stderr.tail;
      const separator = captured === "" || captured.endsWith("\n") ? "" : "\n";
      stderr.appendBytes(Buffer.from(separator + err));
    }
    const finish = Date.now();
    db.query(
      `UPDATE runs SET finished_at = ?, finished_at_ms = ?, exit_code = ?,
                       stdout = ?, stderr = ?, stdout_total_bytes = ?, stderr_total_bytes = ?, duration_ms = ?
       WHERE id = ? AND finished_at IS NULL`,
    ).run(
      new Date(finish).toISOString(),
      finish,
      exitCode,
      stdout.tail,
      stderr.tail,
      stdout.totalBytes,
      stderr.totalBytes,
      finish - start,
      run.id,
    );
  };

  const completion = (async () => {
    try {
      const result = await execute(containerId, cron.command, {
        signal: controller.signal,
        timeout_ms: cron.timeout_ms,
        output: {
          onStdout: (bytes) => stdout.appendBytes(bytes),
          onStderr: (bytes) => stderr.appendBytes(bytes),
        },
        onExecId: (id) => {
          entry.execId = id;
        },
      });
      if (controller.signal.aborted) throw new Error("Execution aborted");
      finalize(result.exitCode, result.stdout, result.stderr);
    } catch (e) {
      if (controller.signal.aborted) {
        const outcome = await entry.stopOutcome;
        finalize(-1, "", outcome?.message ?? "Stopped by user");
      } else {
        const message = e instanceof Error ? e.message : "Unknown error";
        finalize(-1, "", message);
      }
    } finally {
      activeRuns.delete(run.id);
    }
  })();
  return { runId: run.id, completion };
}

export async function stopCronRun(
  runId: number,
  kill: typeof killExec = killExec,
): Promise<CronStopOutcome | undefined> {
  const active = activeRuns.get(runId);
  if (!active) return undefined;
  if (active.stopOutcome) return active.stopOutcome;
  active.stopOutcome = (async () => {
    if (!active.execId)
      return {
        ok: false,
        live_remaining: 0,
        message: "Stop requested before exec ID was available; process state unknown",
      };
    try {
      const result = await kill(active.execId);
      if (result.ok)
        return {
          ok: true,
          live_remaining: 0,
          message: "Stopped by user; execution is no longer running",
        };
      return {
        ok: false,
        live_remaining: result.live,
        message: `Kill incomplete: ${result.live} known survivor(s); process state unknown. Do not retry blindly`,
      };
    } catch {
      return {
        ok: false,
        live_remaining: 0,
        message: "Kill failed; process state unknown. Do not retry blindly",
      };
    }
  })();
  active.controller.abort();
  return active.stopOutcome;
}

let cronInterval: ReturnType<typeof setInterval> | null = null;

export function startCronScheduler() {
  writeLog("[cron] Scheduler started — checking every 60s");
  cronInterval = setInterval(tick, 60_000);
}

export function stopCronScheduler() {
  if (cronInterval !== null) {
    clearInterval(cronInterval);
    cronInterval = null;
  }
}

export function interruptActiveRuns() {
  const now = Date.now();
  for (const [runId, active] of activeRuns) {
    active.controller.abort();
    db.query(
      `UPDATE runs SET finished_at = ?, finished_at_ms = ?, exit_code = -1, stderr = ?
       WHERE id = ? AND finished_at IS NULL`,
    ).run(new Date(now).toISOString(), now, "[moor shutting down; cron run aborted]", runId);
  }
  activeRuns.clear();
}
