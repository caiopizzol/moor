import { writeLog } from "./log";
import db from "./db";

const DEFAULT_RETENTION_DAYS = 30;
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

let intervalHandle: ReturnType<typeof setInterval> | null = null;

export function resolveRetentionDays(raw: string | undefined): number {
  if (!raw) return DEFAULT_RETENTION_DAYS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_RETENTION_DAYS;
  return Math.floor(n);
}

export function pruneHistory(cutoffMs: number): { samples: number; events: number } {
  const s = db.query("DELETE FROM project_resource_samples WHERE sampled_at_ms < ?").run(cutoffMs);
  const e = db.query("DELETE FROM project_events WHERE occurred_at_ms < ?").run(cutoffMs);
  return { samples: s.changes, events: e.changes };
}

export function runRetention(retentionDays: number, nowMs: number = Date.now()): void {
  const cutoff = nowMs - retentionDays * DAY_MS;
  const { samples, events } = pruneHistory(cutoff);
  if (samples > 0 || events > 0) {
    writeLog(
      `[history-retention] pruned ${samples} sample(s), ${events} event(s) older than ${retentionDays}d`,
    );
  }
}

export function startHistoryRetention(): void {
  const days = resolveRetentionDays(process.env.MOOR_HISTORY_RETENTION_DAYS);
  writeLog(`[history-retention] enabled: prune samples/events older than ${days}d, hourly`);

  runRetention(days);
  intervalHandle = setInterval(() => runRetention(days), PRUNE_INTERVAL_MS);
}

export function stopHistoryRetention(): void {
  if (intervalHandle !== null) {
    clearInterval(intervalHandle);
    intervalHandle = null;
  }
}
