import { writeLog } from "./log";
import db from "./db";
import { SOCKET as SOCKET_PATH } from "./docker";
import { errorResponse, isJsonObject, readJsonValue } from "./http";
import { appendProjectEvent } from "./project-events";

const INTERVAL_MS = 30_000;

let intervalHandle: ReturnType<typeof setInterval> | null = null;
let cycleRunning = false;

export type LiveStatus = "running" | "restarting" | "stopped" | "error" | "missing";

const DOCKER_BACKOFF_RESET_MS = 10_000;

export type ContainerState = {
  Running: boolean;
  Restarting?: boolean;
  Paused?: boolean;
  ExitCode?: number;
  OOMKilled?: boolean;
  RestartCount?: number;
  StartedAt?: string;
  Health?: { Status: string; deadlineMs: number };
};

function restartedRecently(state: ContainerState, nowMs: number): boolean {
  if (!state.RestartCount || !state.StartedAt) return false;
  return nowMs - Date.parse(state.StartedAt) < DOCKER_BACKOFF_RESET_MS;
}

export function parseContainerState(
  state: ContainerState,
  nowMs = Date.now(),
): {
  live_status: Exclude<LiveStatus, "missing">;
  live_exit_code: number | null;
} {
  if (state.Restarting) {
    return { live_status: "restarting", live_exit_code: state.ExitCode ?? null };
  }
  if (state.Running) {
    return {
      live_status: restartedRecently(state, nowMs) ? "restarting" : "running",
      live_exit_code: null,
    };
  }
  const exitCode = state.ExitCode ?? 0;
  if (exitCode === 0 && !state.OOMKilled) {
    return { live_status: "stopped", live_exit_code: 0 };
  }
  return { live_status: "error", live_exit_code: exitCode };
}

function healthDeadlineMs(config: unknown): number {
  const check = isJsonObject(config) ? config : {};
  function duration(value: unknown, fallback: number): number {
    return typeof value === "number" && value > 0 ? value / 1_000_000 : fallback;
  }
  const retries = typeof check.Retries === "number" && check.Retries > 0 ? check.Retries : 3;
  const timeout = duration(check.Timeout, 30_000);
  const startPeriod = duration(check.StartPeriod, 0);
  const startInterval = startPeriod > 0 ? duration(check.StartInterval, 5_000) : 0;
  const lastUncountedProbeEnds = startPeriod + startInterval + timeout;
  return lastUncountedProbeEnds + retries * (duration(check.Interval, 30_000) + timeout) + 5_000;
}

export function readContainerState(
  value: unknown,
  restartCount?: unknown,
  healthcheck?: unknown,
): ContainerState | null {
  if (!isJsonObject(value) || typeof value.Running !== "boolean") return null;
  const state: ContainerState = { Running: value.Running };
  if (typeof value.Restarting === "boolean") state.Restarting = value.Restarting;
  if (typeof value.Paused === "boolean") state.Paused = value.Paused;
  if (typeof value.ExitCode === "number") state.ExitCode = value.ExitCode;
  if (typeof value.OOMKilled === "boolean") state.OOMKilled = value.OOMKilled;
  if (typeof value.StartedAt === "string") state.StartedAt = value.StartedAt;
  if (
    isJsonObject(value.Health) &&
    typeof value.Health.Status === "string" &&
    value.Health.Status !== "none"
  ) {
    state.Health = { Status: value.Health.Status, deadlineMs: healthDeadlineMs(healthcheck) };
  }
  if (typeof restartCount === "number") state.RestartCount = restartCount;
  return state;
}

export type InspectResult =
  | { ok: true; state: ContainerState; imageId?: string; name?: string }
  | { ok: false; kind: "missing" }
  | { ok: false; kind: "error"; message: string };

export type Inspector = (containerId: string) => Promise<InspectResult>;

export const realInspect: Inspector = async (containerId: string) => {
  try {
    const res = await fetch(
      `http://localhost/v1.44/containers/${encodeURIComponent(containerId)}/json`,
      { unix: SOCKET_PATH, signal: AbortSignal.timeout(5000) },
    );
    if (res.status === 404) return { ok: false, kind: "missing" };
    if (!res.ok) {
      return { ok: false, kind: "error", message: `inspect ${res.status}` };
    }
    const data = await readJsonValue(res);
    const healthcheck =
      isJsonObject(data) && isJsonObject(data.Config) ? data.Config.Healthcheck : undefined;
    const state = isJsonObject(data)
      ? readContainerState(data.State, data.RestartCount, healthcheck)
      : null;
    if (!state) {
      return { ok: false, kind: "error", message: "inspect returned no valid State object" };
    }
    return {
      ok: true,
      state,
      imageId: isJsonObject(data) && typeof data.Image === "string" ? data.Image : undefined,
      name: isJsonObject(data) && typeof data.Name === "string" ? data.Name : undefined,
    };
  } catch (e) {
    return {
      ok: false,
      kind: "error",
      message: e instanceof Error ? e.message : String(e),
    };
  }
};

export function setProjectLiveState(
  projectId: number,
  containerId: string | null,
  liveStatus: LiveStatus,
  liveExitCode: number | null,
): void {
  const prev = db
    .query<
      {
        live_status: string | null;
      },
      import("bun:sqlite").SQLQueryBindings[]
    >("SELECT live_status FROM projects WHERE id = ? AND container_id IS ?")
    .get(projectId, containerId);
  if (!prev) return;
  db.query(
    `UPDATE projects
     SET live_status = ?, live_exit_code = ?, live_checked_at = datetime('now'), live_error = NULL
     WHERE id = ?`,
  ).run(liveStatus, liveExitCode, projectId);
  if (prev.live_status !== liveStatus) {
    appendProjectEvent({
      projectId,
      containerId,
      source: "poll",
      action: `live:${liveStatus}`,
      occurredAtMs: Date.now(),
    });
  }
}

export function setProjectRecordedStatus(
  projectId: number,
  status: string,
  containerId: string | null = null,
): void {
  const prev = db
    .query<
      {
        status: string | null;
      },
      import("bun:sqlite").SQLQueryBindings[]
    >("SELECT status FROM projects WHERE id = ?")
    .get(projectId);
  db.query("UPDATE projects SET status = ? WHERE id = ?").run(status, projectId);
  if (prev && prev.status !== status) {
    appendProjectEvent({
      projectId,
      containerId,
      source: "moor_action",
      action: `status:${status}`,
      occurredAtMs: Date.now(),
    });
  }
}

function recordContainerState(
  projectId: number,
  containerId: string,
  state: ContainerState,
): Exclude<LiveStatus, "missing"> {
  const { live_status, live_exit_code } = parseContainerState(state);
  const prev = db
    .query<
      { live_status: string | null; live_exit_code: number | null },
      import("bun:sqlite").SQLQueryBindings[]
    >("SELECT live_status, live_exit_code FROM projects WHERE id = ? AND container_id = ?")
    .get(projectId, containerId);
  const alreadyStopped =
    prev?.live_status === "stopped" &&
    (prev.live_exit_code === null || prev.live_exit_code === live_exit_code);
  const shown =
    live_status === "error" && alreadyStopped && !state.OOMKilled ? "stopped" : live_status;
  setProjectLiveState(projectId, containerId, shown, live_exit_code);
  return shown;
}

const stopCounts = new Map<number, number>();

function stopCount(projectId: number): number {
  return stopCounts.get(projectId) ?? 0;
}

export async function refreshLiveState(
  projectId: number,
  containerId: string,
  inspect: Inspector = realInspect,
): Promise<void> {
  const stopsBefore = stopCount(projectId);
  const result = await inspect(containerId);
  if (stopCount(projectId) !== stopsBefore) return;
  if (result.ok) recordContainerState(projectId, containerId, result.state);
  else if (result.kind === "missing") setProjectLiveState(projectId, containerId, "missing", null);
  else writeLiveError(projectId, containerId, result.message);
}

export async function recordLiveStop(
  projectId: number,
  containerId: string,
  wasRunning: boolean,
  inspect: Inspector = realInspect,
): Promise<void> {
  stopCounts.set(projectId, stopCount(projectId) + 1);
  if (wasRunning) setProjectLiveState(projectId, containerId, "stopped", null);
  await refreshLiveState(projectId, containerId, inspect);
}

function writeLiveError(projectId: number, containerId: string, message: string): void {
  db.query("UPDATE projects SET live_error = ? WHERE id = ? AND container_id = ?").run(
    message,
    projectId,
    containerId,
  );
}

export async function reconcileOnce(inspect: Inspector = realInspect): Promise<void> {
  if (cycleRunning) {
    writeLog("[status-reconciler] previous cycle still running; skipping this tick");
    return;
  }
  cycleRunning = true;
  try {
    const rows = db
      .query<{ id: number; container_id: string }, import("bun:sqlite").SQLQueryBindings[]>(
        "SELECT id, container_id FROM projects WHERE container_id IS NOT NULL",
      )
      .all();

    for (const row of rows) {
      await refreshLiveState(row.id, row.container_id, inspect);
    }
  } finally {
    cycleRunning = false;
  }
}

export function startStatusReconciler(): void {
  writeLog(`[status-reconciler] enabled: live status sync every ${INTERVAL_MS / 1000}s`);
  intervalHandle = setInterval(() => {
    void reconcileOnce();
  }, INTERVAL_MS);
}

export function stopStatusReconciler(): void {
  if (intervalHandle !== null) {
    clearInterval(intervalHandle);
    intervalHandle = null;
  }
}

export type LiveRequireResult =
  | { ok: true }
  | { ok: false; reason: "no_container" }
  | { ok: false; reason: "not_running"; live_status: Exclude<LiveStatus, "missing"> }
  | { ok: false; reason: "missing" }
  | { ok: false; reason: "docker_error"; message: string };

export async function requireLiveContainer(
  project: { id: number; container_id: string | null },
  inspect: Inspector = realInspect,
): Promise<LiveRequireResult> {
  if (!project.container_id) {
    return { ok: false, reason: "no_container" };
  }
  const stopsBefore = stopCount(project.id);
  const result = await inspect(project.container_id);
  if (stopCount(project.id) !== stopsBefore) {
    return { ok: false, reason: "not_running", live_status: "stopped" };
  }
  if (!result.ok) {
    if (result.kind === "missing") {
      setProjectLiveState(project.id, project.container_id, "missing", null);
      return { ok: false, reason: "missing" };
    }
    writeLiveError(project.id, project.container_id, result.message);
    return { ok: false, reason: "docker_error", message: result.message };
  }
  const live_status = recordContainerState(project.id, project.container_id, result.state);
  if (result.state.Running && !result.state.Restarting) return { ok: true };
  return { ok: false, reason: "not_running", live_status };
}

export function liveRequireErrorResponse(result: LiveRequireResult): Response | null {
  if (result.ok) return null;
  switch (result.reason) {
    case "no_container":
      return errorResponse("Project has no container; build/start it first", 400);
    case "missing":
      return Response.json(
        { error: "Container record is stale (Docker has no such container)", reason: "missing" },
        { status: 409 },
      );
    case "not_running":
      return Response.json(
        {
          error: "Container is not running",
          reason: "not_running",
          live_status: result.live_status,
        },
        { status: 409 },
      );
    case "docker_error":
      return Response.json(
        { error: "Docker unreachable", reason: "docker_error", message: result.message },
        { status: 503 },
      );
  }
}

export function previousContainerSuffix(containerId: string): string {
  return `-previous-${containerId}`;
}

export async function reconcileProjectStatusAfterInterrupt(
  projectId: number,
  containerId: string | null,
  inspect: Inspector = realInspect,
): Promise<"running" | "stopped" | "unchanged"> {
  let next: "running" | "stopped" = "stopped";
  if (containerId) {
    const result = await inspect(containerId);
    if (result.ok && result.name?.endsWith(previousContainerSuffix(containerId))) {
      return "unchanged";
    }
    if (!result.ok && result.kind === "error") {
      const recorded = db
        .query<{ status: string }, [number]>("SELECT status FROM projects WHERE id = ?")
        .get(projectId);
      if (recorded?.status === "running") return "unchanged";
    }
    if (result.ok && result.state.Running) next = "running";
  }
  setProjectRecordedStatus(projectId, next, containerId);
  return next;
}
