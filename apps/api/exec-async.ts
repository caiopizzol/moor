import { writeError, writeWarn } from "./log";
import db, { requireRow } from "./db";
import { execInContainerStreaming, killExec } from "./docker";
import { TAIL_CAP_BYTES, TailBuffer } from "./output-cap";

export const EXEC_ASYNC_TIMEOUT_DEFAULT_MS = 86_400_000;
export const EXEC_ASYNC_TIMEOUT_MIN_MS = 60_000;
export const EXEC_ASYNC_TIMEOUT_MAX_MS = 86_400_000;

type ActiveRun = {
  execId: string;
  abort: AbortController;
  stdout: TailBuffer;
  stderr: TailBuffer;
  startedAtMs: number;
};

const activeRuns = new Map<number, ActiveRun>();

export function _seedActiveExecRunForTest(runId: number, execId: string): AbortController {
  const abort = new AbortController();
  activeRuns.set(runId, {
    execId,
    abort,
    stdout: new TailBuffer(),
    stderr: new TailBuffer(),
    startedAtMs: Date.now(),
  });
  return abort;
}

export function _hasActiveExecRunForTest(runId: number): boolean {
  return activeRuns.has(runId);
}

export type RunState = "running" | "exited" | "stopped" | "timed_out" | "error";

type ExecRunRow = {
  id: number;
  project_id: number;
  command: string;
  state: RunState;
  exit_code: number | null;
  stdout: string;
  stderr: string;
  stdout_total_bytes: number;
  stderr_total_bytes: number;
  timeout_ms: number;
  killed_pid: string | null;
  error_message: string | null;
  started_at: string;
  finished_at: string | null;
  started_at_ms: number | null;
  finished_at_ms: number | null;
};

export type RunStatus = ExecRunRow & { duration_ms: number };

export function startAsyncExec(params: {
  projectId: number;
  containerId: string;
  command: string;
  timeoutMs: number;
}): { runId: number } {
  const startedAtMs = Date.now();
  const inserted = requireRow(
    db
      .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
        "INSERT INTO exec_runs (project_id, command, state, timeout_ms, started_at_ms) VALUES (?, ?, 'running', ?, ?) RETURNING id",
      )
      .get(params.projectId, params.command, params.timeoutMs, startedAtMs),
  );
  const runId = inserted.id;

  const abort = new AbortController();
  const active: ActiveRun = {
    execId: "",
    abort,
    stdout: new TailBuffer(TAIL_CAP_BYTES),
    stderr: new TailBuffer(TAIL_CAP_BYTES),
    startedAtMs,
  };
  activeRuns.set(runId, active);

  const safetyTimer = setTimeout(async () => {
    if (!activeRuns.has(runId)) return;
    abort.abort();
    let killResult: { sentTo: string | null; live: number } = { sentTo: null, live: 0 };
    if (active.execId) {
      try {
        killResult = await killExec(active.execId);
      } catch (e) {
        writeWarn(`[exec-async] kill on timeout failed for run ${runId}:`, e);
      }
    }
    if (killResult.sentTo !== null && killResult.live === 0) {
      tryFinalize(runId, "timed_out", null, killResult.sentTo, null);
    } else if (killResult.sentTo !== null && killResult.live > 0) {
      tryFinalize(
        runId,
        "error",
        null,
        killResult.sentTo,
        `safety timeout (${params.timeoutMs}ms) fired; kill attempted but ${killResult.live} descendant(s) remained; process state unknown`,
      );
    } else {
      tryFinalize(
        runId,
        "error",
        null,
        null,
        `safety timeout (${params.timeoutMs}ms) fired; could not locate process to kill`,
      );
    }
  }, params.timeoutMs);

  void (async () => {
    try {
      const { exitCode } = await execInContainerStreaming(
        params.containerId,
        params.command,
        {
          onStdout: (b) => active.stdout.appendBytes(b),
          onStderr: (b) => active.stderr.appendBytes(b),
        },
        {
          signal: abort.signal,
          onExecId: (id) => {
            active.execId = id;
          },
        },
      );

      if (abort.signal.aborted) return;
      tryFinalize(runId, "exited", exitCode, null, null);
    } catch (e) {
      if (abort.signal.aborted) return;
      const message = e instanceof Error ? e.message : String(e);
      writeError(`[exec-async] run ${runId} failed:`, message);
      tryFinalize(runId, "error", null, null, message);
    } finally {
      clearTimeout(safetyTimer);
    }
  })();

  return { runId };
}

export async function stopAsyncExec(runId: number): Promise<{
  ok: boolean;
  state: RunState | "not_found" | "not_running";
  killed_pid: string | null;
  live_remaining: number;
  message: string;
}> {
  const row = db
    .query<
      {
        state: RunState;
      },
      import("bun:sqlite").SQLQueryBindings[]
    >("SELECT state FROM exec_runs WHERE id = ?")
    .get(runId);
  if (!row) {
    return {
      ok: false,
      state: "not_found",
      killed_pid: null,
      live_remaining: 0,
      message: `run ${runId} not found`,
    };
  }
  if (row.state !== "running") {
    return {
      ok: false,
      state: "not_running",
      killed_pid: null,
      live_remaining: 0,
      message: `run ${runId} is in state '${row.state}', not running`,
    };
  }

  const active = activeRuns.get(runId);
  if (!active) {
    tryFinalize(
      runId,
      "error",
      null,
      null,
      "process may still be running; no active kill handle (moor restart or internal bug)",
    );
    return finalizedResponse(runId, "no active kill handle for this run; marked as error");
  }

  if (!active.execId) {
    active.abort.abort();
    tryFinalize(runId, "error", null, null, "stop called before exec had started");
    return finalizedResponse(runId, "exec had not started yet; marked as error");
  }

  active.abort.abort();
  const result = await killExec(active.execId);

  if (result.sentTo !== null && result.live === 0) {
    const won = tryFinalize(runId, "stopped", null, result.sentTo, null);
    if (won) {
      return {
        ok: true,
        state: "stopped",
        killed_pid: result.sentTo,
        live_remaining: 0,
        message: `Process tree terminated (container pid ${result.sentTo})`,
      };
    }

    return finalizedResponse(
      runId,
      `Kill signal sent (pid ${result.sentTo}, live=0) but the run had already entered a terminal state`,
    );
  }

  if (result.sentTo !== null && result.live > 0) {
    tryFinalize(
      runId,
      "error",
      null,
      result.sentTo,
      `kill attempted on pid ${result.sentTo} but ${result.live} descendant(s) remained; process state unknown`,
    );
    const current = readState(runId);
    return {
      ok: false,
      state: current ?? "error",
      killed_pid: result.sentTo,
      live_remaining: result.live,
      message: `Kill attempted on pid ${result.sentTo} but ${result.live} descendant(s) still running; marked error (no retry — pidfile is gone)`,
    };
  }

  tryFinalize(
    runId,
    "error",
    null,
    null,
    "kill could not locate the process (no pidfile); container may need restart",
  );
  return finalizedResponse(runId, "kill could not locate the process; marked as error");
}

export type ExecKiller = (execId: string) => Promise<{ sentTo: string | null; live: number }>;

const PER_KILL_TIMEOUT_MS = 3000;

export async function interruptActiveExecRuns(
  reason: string,
  killer: ExecKiller = killExec,
): Promise<number[]> {
  const entries = [...activeRuns.entries()];
  if (entries.length === 0) return [];

  const reasonBytes = new TextEncoder().encode(`\n${reason}\n`);

  const results = await Promise.allSettled(
    entries.map(async ([runId, active]) => {
      active.abort.abort();

      active.stderr.appendBytes(reasonBytes);

      if (!active.execId) {
        const won = tryFinalize(
          runId,
          "error",
          null,
          null,
          `${reason} exec had not started before shutdown`,
        );
        return won ? runId : null;
      }

      let killResult: { sentTo: string | null; live: number } | null = null;
      let killError: string | null = null;
      try {
        killResult = await Promise.race([
          killer(active.execId),
          new Promise<never>((_, reject) =>
            setTimeout(
              () => reject(new Error(`kill timeout after ${PER_KILL_TIMEOUT_MS}ms`)),
              PER_KILL_TIMEOUT_MS,
            ),
          ),
        ]);
      } catch (e) {
        killError = e instanceof Error ? e.message : String(e);
        writeWarn(`[exec-async] kill on shutdown failed for run ${runId}:`, killError);
      }

      if (killResult && killResult.sentTo !== null && killResult.live === 0) {
        const won = tryFinalize(runId, "stopped", null, killResult.sentTo, null);
        return won ? runId : null;
      }

      const errorMessage = killError
        ? `${reason} kill outcome unknown (${killError}); process may have continued`
        : killResult && killResult.sentTo !== null && killResult.live > 0
          ? `${reason} kill attempted on pid ${killResult.sentTo} but ${killResult.live} descendant(s) remained; process state unknown`
          : `${reason} kill could not locate the process; container may need restart`;
      const won = tryFinalize(runId, "error", null, killResult?.sentTo ?? null, errorMessage);
      return won ? runId : null;
    }),
  );

  const interrupted: number[] = [];
  for (const r of results) {
    if (r.status === "fulfilled" && r.value !== null) {
      interrupted.push(r.value);
    }
  }
  return interrupted;
}

export function getRunStatus(runId: number): RunStatus | null {
  const row = db
    .query<ExecRunRow, import("bun:sqlite").SQLQueryBindings[]>(
      "SELECT * FROM exec_runs WHERE id = ?",
    )
    .get(runId);
  if (!row) return null;

  const active = activeRuns.get(runId);
  if (active && row.state === "running") {
    return {
      ...row,
      stdout: active.stdout.tail,
      stderr: active.stderr.tail,
      stdout_total_bytes: active.stdout.totalBytes,
      stderr_total_bytes: active.stderr.totalBytes,
      duration_ms: Date.now() - active.startedAtMs,
    };
  }

  const startedMs =
    row.started_at_ms ?? (row.started_at ? new Date(`${row.started_at}Z`).getTime() : Date.now());
  const finishedMs =
    row.finished_at_ms ??
    (row.finished_at ? new Date(`${row.finished_at}Z`).getTime() : Date.now());
  return { ...row, duration_ms: finishedMs - startedMs };
}

function tryFinalize(
  runId: number,
  state: RunState,
  exitCode: number | null,
  killedPid: string | null,
  errorMessage: string | null,
): boolean {
  const active = activeRuns.get(runId);

  const finishedAtMs = Date.now();
  let result: { changes: number };
  if (active) {
    result = db
      .query(
        `UPDATE exec_runs
         SET state = ?, exit_code = ?, stdout = ?, stderr = ?,
             stdout_total_bytes = ?, stderr_total_bytes = ?,
             killed_pid = ?, error_message = ?,
             finished_at = datetime('now'), finished_at_ms = ?
         WHERE id = ? AND state = 'running'`,
      )
      .run(
        state,
        exitCode,
        active.stdout.tail,
        active.stderr.tail,
        active.stdout.totalBytes,
        active.stderr.totalBytes,
        killedPid,
        errorMessage,
        finishedAtMs,
        runId,
      );
    activeRuns.delete(runId);
  } else {
    result = db
      .query(
        `UPDATE exec_runs
         SET state = ?, exit_code = ?,
             killed_pid = ?, error_message = ?,
             finished_at = datetime('now'), finished_at_ms = ?
         WHERE id = ? AND state = 'running'`,
      )
      .run(state, exitCode, killedPid, errorMessage, finishedAtMs, runId);
  }
  return result.changes > 0;
}

function readState(runId: number): RunState | null {
  const row = db
    .query<
      {
        state: RunState;
      },
      import("bun:sqlite").SQLQueryBindings[]
    >("SELECT state FROM exec_runs WHERE id = ?")
    .get(runId);
  return row?.state ?? null;
}

function finalizedResponse(
  runId: number,
  message: string,
): { ok: false; state: RunState; killed_pid: null; live_remaining: 0; message: string } {
  const state = readState(runId) ?? "error";
  return { ok: false, state, killed_pid: null, live_remaining: 0, message };
}
