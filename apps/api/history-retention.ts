import { writeLog } from "./log";
import db from "./db";

const DEFAULT_RETENTION_DAYS = 30;
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

let intervalHandle: ReturnType<typeof setInterval> | null = null;

export function resolveRetentionDays(raw: string | undefined): number {
  if (!raw) return DEFAULT_RETENTION_DAYS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1) return DEFAULT_RETENTION_DAYS;
  return Math.floor(n);
}

export function pruneHistory(cutoffMs: number) {
  const s = db.query("DELETE FROM project_resource_samples WHERE sampled_at_ms < ?").run(cutoffMs);
  const e = db.query("DELETE FROM project_events WHERE occurred_at_ms < ?").run(cutoffMs);
  const runs = db
    .query(`
    DELETE FROM runs
    WHERE finished_at IS NOT NULL
      AND COALESCE(finished_at_ms, strftime('%s', finished_at) * 1000) < ?
      AND (kind = 'cron' OR id <> (
        SELECT d.id FROM runs d
        WHERE d.project_id = runs.project_id AND d.kind = 'deploy' AND d.finished_at IS NOT NULL
        ORDER BY d.started_at_ms DESC, d.id DESC LIMIT 1
      ))`)
    .run(cutoffMs);
  const execs = db
    .query(`
    DELETE FROM exec_runs
    WHERE state != 'running' AND finished_at IS NOT NULL
      AND COALESCE(finished_at_ms, strftime('%s', finished_at) * 1000) < ?`)
    .run(cutoffMs);
  return { samples: s.changes, events: e.changes, runs: runs.changes, execs: execs.changes };
}

export function runRetention(retentionDays: number, nowMs: number = Date.now()): void {
  const cutoff = nowMs - retentionDays * DAY_MS;
  const { samples, events, runs, execs } = pruneHistory(cutoff);
  if (samples + events + runs + execs > 0) {
    writeLog(
      `[history-retention] pruned ${samples} sample(s), ${events} event(s), ${runs} run(s), ${execs} exec(s) older than ${retentionDays}d`,
    );
  }
}

export function startHistoryRetention(): void {
  const days = resolveRetentionDays(process.env.MOOR_HISTORY_RETENTION_DAYS);
  writeLog(
    `[history-retention] enabled: prune samples, events and finished jobs older than ${days}d, hourly`,
  );

  runRetention(days);
  intervalHandle = setInterval(() => runRetention(days), PRUNE_INTERVAL_MS);
}

export function stopHistoryRetention(): void {
  if (intervalHandle !== null) {
    clearInterval(intervalHandle);
    intervalHandle = null;
  }
}
