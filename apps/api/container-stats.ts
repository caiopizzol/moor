import { isJsonObject } from "./http";

export type StatsResponse = {
  running: true;
  cpu_percent: number;
  memory_bytes: number;
  memory_limit_bytes: number;
  memory_percent: number;
  network_rx_bytes: number;
  network_tx_bytes: number;
  block_read_bytes: number;
  block_write_bytes: number;
  pids: number;
};

export type NotRunningResponse = {
  running: false;
  cpu_percent: 0;
  memory_bytes: 0;
  memory_limit_bytes: 0;
  memory_percent: 0;
  network_rx_bytes: 0;
  network_tx_bytes: 0;
  block_read_bytes: 0;
  block_write_bytes: 0;
  pids: 0;
};

export type ContainerStatsResponse = StatsResponse | NotRunningResponse;

export const NOT_RUNNING: NotRunningResponse = {
  running: false,
  cpu_percent: 0,
  memory_bytes: 0,
  memory_limit_bytes: 0,
  memory_percent: 0,
  network_rx_bytes: 0,
  network_tx_bytes: 0,
  block_read_bytes: 0,
  block_write_bytes: 0,
  pids: 0,
};

export type DockerStatsPayload = {
  read?: string;
  cpu_stats?: {
    cpu_usage?: { total_usage?: number; percpu_usage?: number[] };

    system_cpu_usage?: number | null;
    online_cpus?: number | null;
  };
  precpu_stats?: {
    cpu_usage?: { total_usage?: number };
    system_cpu_usage?: number | null;
  };
  memory_stats?: {
    usage?: number;
    limit?: number;

    stats?: { total_inactive_file?: number; inactive_file?: number };
  };
  networks?: Record<string, { rx_bytes?: number; tx_bytes?: number }>;
  blkio_stats?: {
    io_service_bytes_recursive?: Array<{ op?: string; value?: number }> | null;
  };
  pids_stats?: { current?: number };
};

function num(value: unknown): number | undefined {
  return typeof value === "number" ? value : undefined;
}

function nullableNum(value: unknown): number | null | undefined {
  return value === null ? null : num(value);
}

function parseCpuStats(value: unknown): DockerStatsPayload["cpu_stats"] {
  if (!isJsonObject(value)) return undefined;
  const usage = isJsonObject(value.cpu_usage) ? value.cpu_usage : undefined;
  const percpu = usage?.percpu_usage;
  return {
    cpu_usage: usage
      ? {
          total_usage: num(usage.total_usage),
          percpu_usage: Array.isArray(percpu)
            ? percpu.filter((n): n is number => typeof n === "number")
            : undefined,
        }
      : undefined,
    system_cpu_usage: nullableNum(value.system_cpu_usage),
    online_cpus: nullableNum(value.online_cpus),
  };
}

function parsePreCpuStats(value: unknown): DockerStatsPayload["precpu_stats"] {
  if (!isJsonObject(value)) return undefined;
  const usage = isJsonObject(value.cpu_usage) ? value.cpu_usage : undefined;
  return {
    cpu_usage: usage ? { total_usage: num(usage.total_usage) } : undefined,
    system_cpu_usage: nullableNum(value.system_cpu_usage),
  };
}

function parseMemoryStats(value: unknown): DockerStatsPayload["memory_stats"] {
  if (!isJsonObject(value)) return undefined;
  const stats = isJsonObject(value.stats) ? value.stats : undefined;
  return {
    usage: num(value.usage),
    limit: num(value.limit),
    stats: stats
      ? {
          total_inactive_file: num(stats.total_inactive_file),
          inactive_file: num(stats.inactive_file),
        }
      : undefined,
  };
}

function parseNetworks(value: unknown): DockerStatsPayload["networks"] {
  if (!isJsonObject(value)) return undefined;
  const out: NonNullable<DockerStatsPayload["networks"]> = {};
  for (const [name, iface] of Object.entries(value)) {
    if (!isJsonObject(iface)) continue;
    out[name] = { rx_bytes: num(iface.rx_bytes), tx_bytes: num(iface.tx_bytes) };
  }
  return out;
}

function parseBlkioStats(value: unknown): DockerStatsPayload["blkio_stats"] {
  if (!isJsonObject(value)) return undefined;
  const entries = value.io_service_bytes_recursive;
  if (!Array.isArray(entries)) return { io_service_bytes_recursive: null };
  return {
    io_service_bytes_recursive: entries.filter(isJsonObject).map((entry) => ({
      op: typeof entry.op === "string" ? entry.op : undefined,
      value: num(entry.value),
    })),
  };
}

export function parseDockerStatsPayload(value: unknown): DockerStatsPayload | null {
  if (!isJsonObject(value)) return null;
  const pids = isJsonObject(value.pids_stats) ? value.pids_stats : undefined;
  return {
    read: typeof value.read === "string" ? value.read : undefined,
    cpu_stats: parseCpuStats(value.cpu_stats),
    precpu_stats: parsePreCpuStats(value.precpu_stats),
    memory_stats: parseMemoryStats(value.memory_stats),
    networks: parseNetworks(value.networks),
    blkio_stats: parseBlkioStats(value.blkio_stats),
    pids_stats: pids ? { current: num(pids.current) } : undefined,
  };
}

export function isStoppedPayload(payload: DockerStatsPayload): boolean {
  if (payload.read === "0001-01-01T00:00:00Z") return true;
  if (payload.cpu_stats?.system_cpu_usage == null) return true;
  return false;
}

export function computeCpuPercent(payload: DockerStatsPayload): number {
  const cur = payload.cpu_stats ?? {};
  const pre = payload.precpu_stats ?? {};
  const cpuDelta = (cur.cpu_usage?.total_usage ?? 0) - (pre.cpu_usage?.total_usage ?? 0);
  const sysDelta = (cur.system_cpu_usage ?? 0) - (pre.system_cpu_usage ?? 0);
  const cpus = cur.online_cpus ?? cur.cpu_usage?.percpu_usage?.length ?? 0;
  return cpuPercentFromDeltas(cpuDelta, sysDelta, cpus);
}

export function cpuPercentFromDeltas(cpuDelta: number, sysDelta: number, cpus: number): number {
  if (cpuDelta <= 0 || sysDelta <= 0 || cpus <= 0) return 0;
  const pct = (cpuDelta / sysDelta) * cpus * 100;
  return Math.round(pct * 100) / 100;
}

export function computeMemory(payload: DockerStatsPayload): {
  bytes: number;
  limit_bytes: number;
  percent: number;
} {
  const m = payload.memory_stats ?? {};
  const usage = m.usage ?? 0;
  const limit = m.limit ?? 0;
  const v1 = m.stats?.total_inactive_file;
  const v2 = m.stats?.inactive_file;
  let bytes = usage;
  if (v1 !== undefined && v1 < usage) bytes = usage - v1;
  else if (v2 !== undefined && v2 < usage) bytes = usage - v2;
  const percent = limit > 0 ? Math.round((bytes / limit) * 10000) / 100 : 0;
  return { bytes, limit_bytes: limit, percent };
}

export function sumNetwork(payload: DockerStatsPayload): {
  rx_bytes: number;
  tx_bytes: number;
} {
  const nets = payload.networks ?? {};
  let rx = 0;
  let tx = 0;
  for (const iface of Object.values(nets)) {
    rx += iface.rx_bytes ?? 0;
    tx += iface.tx_bytes ?? 0;
  }
  return { rx_bytes: rx, tx_bytes: tx };
}

export function sumBlockIo(payload: DockerStatsPayload): {
  read_bytes: number;
  write_bytes: number;
} {
  const entries = payload.blkio_stats?.io_service_bytes_recursive ?? [];
  let read = 0;
  let write = 0;
  for (const e of entries) {
    const v = e.value ?? 0;
    const tag = (e.op ?? "")[0]?.toLowerCase();
    if (tag === "r") read += v;
    else if (tag === "w") write += v;
  }
  return { read_bytes: read, write_bytes: write };
}

export type RawCounterSample = {
  cpu_total_ns: number;
  cpu_system_ns: number;
  online_cpus: number;
  mem_bytes: number;
  mem_limit_bytes: number;
  net_rx_bytes: number;
  net_tx_bytes: number;
  blk_read_bytes: number;
  blk_write_bytes: number;
  pids: number;
};

export function extractRawSample(payload: DockerStatsPayload): RawCounterSample {
  const mem = computeMemory(payload);
  const net = sumNetwork(payload);
  const blk = sumBlockIo(payload);
  const cpu = payload.cpu_stats ?? {};
  return {
    cpu_total_ns: cpu.cpu_usage?.total_usage ?? 0,
    cpu_system_ns: cpu.system_cpu_usage ?? 0,
    online_cpus: cpu.online_cpus ?? cpu.cpu_usage?.percpu_usage?.length ?? 0,
    mem_bytes: mem.bytes,
    mem_limit_bytes: mem.limit_bytes,
    net_rx_bytes: net.rx_bytes,
    net_tx_bytes: net.tx_bytes,
    blk_read_bytes: blk.read_bytes,
    blk_write_bytes: blk.write_bytes,
    pids: payload.pids_stats?.current ?? 0,
  };
}

export function buildStatsResponse(payload: DockerStatsPayload): StatsResponse {
  const mem = computeMemory(payload);
  const net = sumNetwork(payload);
  const blk = sumBlockIo(payload);
  return {
    running: true,
    cpu_percent: computeCpuPercent(payload),
    memory_bytes: mem.bytes,
    memory_limit_bytes: mem.limit_bytes,
    memory_percent: mem.percent,
    network_rx_bytes: net.rx_bytes,
    network_tx_bytes: net.tx_bytes,
    block_read_bytes: blk.read_bytes,
    block_write_bytes: blk.write_bytes,
    pids: payload.pids_stats?.current ?? 0,
  };
}
