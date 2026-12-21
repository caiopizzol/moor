import { writeLog } from "./log";
import {
  type DockerStatsPayload,
  extractRawSample,
  isStoppedPayload,
  parseDockerStatsPayload,
} from "./container-stats";
import db from "./db";
import { SOCKET as SOCKET_PATH } from "./docker";
import { readJsonValue } from "./http";

const SAMPLE_INTERVAL_MS = 60_000;
const STATS_TIMEOUT_MS = 10_000;

const HOST_SAMPLE_EVERY_N = 5;

export type SampleStatus = "running" | "stopped" | "missing" | "docker_error";

export type StatsFetchResult =
  | { ok: true; payload: DockerStatsPayload }
  | { ok: false; status: Exclude<SampleStatus, "running"> };

export type StatsFetcher = (containerId: string) => Promise<StatsFetchResult>;

export const realStatsFetch: StatsFetcher = async (containerId) => {
  try {
    const res = await fetch(
      `http://localhost/v1.44/containers/${encodeURIComponent(containerId)}/stats?stream=false`,
      { unix: SOCKET_PATH, signal: AbortSignal.timeout(STATS_TIMEOUT_MS) },
    );
    if (res.status === 404) return { ok: false, status: "missing" };
    if (!res.ok) return { ok: false, status: "docker_error" };
    const payload = parseDockerStatsPayload(await readJsonValue(res));
    if (!payload) return { ok: false, status: "docker_error" };
    if (isStoppedPayload(payload)) return { ok: false, status: "stopped" };
    return { ok: true, payload };
  } catch {
    return { ok: false, status: "docker_error" };
  }
};

export type HostSample = {
  cpu_percent: number | null;
  cpu_cores: number | null;
  mem_percent: number | null;
  disk_percent: number | null;
  containers_running: number | null;
  containers_total: number | null;
};
export type HostStatsFetcher = () => Promise<HostSample | null>;

export function writeProjectSample(
  projectId: number,
  containerId: string,
  result: StatsFetchResult,
): void {
  const now = Date.now();
  if (!result.ok) {
    db.query(
      `INSERT INTO project_resource_samples (project_id, container_id, sampled_at_ms, status)
       VALUES (?, ?, ?, ?)`,
    ).run(projectId, containerId, now, result.status);
    return;
  }
  const s = extractRawSample(result.payload);
  db.query(
    `INSERT INTO project_resource_samples
       (project_id, container_id, sampled_at_ms, status,
        cpu_total_ns, cpu_system_ns, online_cpus,
        mem_bytes, mem_limit_bytes,
        net_rx_bytes, net_tx_bytes, blk_read_bytes, blk_write_bytes, pids)
     VALUES (?, ?, ?, 'running', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    projectId,
    containerId,
    now,
    s.cpu_total_ns,
    s.cpu_system_ns,
    s.online_cpus,
    s.mem_bytes,
    s.mem_limit_bytes,
    s.net_rx_bytes,
    s.net_tx_bytes,
    s.blk_read_bytes,
    s.blk_write_bytes,
    s.pids,
  );
}

export function writeHostSample(h: HostSample): void {
  db.query(
    `INSERT INTO host_metric_samples
       (sampled_at_ms, cpu_percent, cpu_cores, mem_percent, disk_percent,
        containers_running, containers_total)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    Date.now(),
    h.cpu_percent,
    h.cpu_cores,
    h.mem_percent,
    h.disk_percent,
    h.containers_running,
    h.containers_total,
  );
}

let cycleRunning = false;

export async function sampleOnce(fetcher: StatsFetcher = realStatsFetch): Promise<void> {
  if (cycleRunning) {
    writeLog("[metrics-sampler] previous cycle still running; skipping this tick");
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
      const result = await fetcher(row.container_id);
      writeProjectSample(row.id, row.container_id, result);
    }
  } finally {
    cycleRunning = false;
  }
}

let intervalHandle: ReturnType<typeof setInterval> | null = null;
let tickCount = 0;

export function startMetricsSampler(hostFetcher: HostStatsFetcher): void {
  writeLog(`[metrics-sampler] enabled: resource samples every ${SAMPLE_INTERVAL_MS / 1000}s`);
  tickCount = 0;
  intervalHandle = setInterval(() => {
    void sampleOnce();
    tickCount += 1;
    if (tickCount % HOST_SAMPLE_EVERY_N === 0) {
      void hostFetcher()
        .then((h) => {
          if (h) writeHostSample(h);
        })
        .catch(() => {});
    }
  }, SAMPLE_INTERVAL_MS);
}

export function stopMetricsSampler(): void {
  if (intervalHandle !== null) {
    clearInterval(intervalHandle);
    intervalHandle = null;
  }
}
