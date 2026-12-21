import { writeError, writeLog, writeWarn } from "./log";
import { readdirSync, statSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import db from "./db";

export const BACKUP_FILE_PREFIX = "moor.db.backup-";
export const DEFAULT_KEEP_BACKUPS = 7;

const MIN_INTERVAL_MS = 60_000;
const MAX_INTERVAL_MS = 2_147_483_647;
const MIN_HOURS = MIN_INTERVAL_MS / 3_600_000;
const MAX_HOURS = MAX_INTERVAL_MS / 3_600_000;

export function backupFilename(epochMs: number): string {
  return `${BACKUP_FILE_PREFIX}${epochMs}`;
}

export function isBackupFile(name: string): boolean {
  return name.startsWith(BACKUP_FILE_PREFIX);
}

export function defaultBackupDir(): string {
  const dbPath = process.env.MOOR_DB_PATH ?? join(import.meta.dir, "..", "..", "data", "moor.db");
  if (dbPath === ":memory:") {
    throw new Error("Cannot determine backup directory: MOOR_DB_PATH is ':memory:'");
  }
  return dirname(dbPath);
}

export type BackupEntry = { path: string; mtimeMs: number; sizeBytes: number };

export function listBackups(dir: string): BackupEntry[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const entries: BackupEntry[] = [];
  for (const name of names) {
    if (!isBackupFile(name)) continue;
    const p = join(dir, name);
    try {
      const s = statSync(p);
      if (!s.isFile()) continue;
      entries.push({ path: p, mtimeMs: s.mtimeMs, sizeBytes: s.size });
    } catch {}
  }
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return entries;
}

export function pruneBackups(dir: string, keep: number): string[] {
  if (keep < 0) throw new Error("keep must be >= 0");
  const list = listBackups(dir);
  if (list.length <= keep) return [];
  const removed: string[] = [];
  for (const entry of list.slice(keep)) {
    try {
      unlinkSync(entry.path);
      removed.push(entry.path);
    } catch (e) {
      writeWarn(`[db-backup] failed to prune ${entry.path}:`, e instanceof Error ? e.message : e);
    }
  }
  return removed;
}

export type BackupResult = { path: string; sizeBytes: number; durationMs: number };

export function runBackup(opts: { dir: string; keep?: number }): BackupResult {
  const start = Date.now();
  const filename = backupFilename(start);
  const targetPath = join(opts.dir, filename);

  const escaped = targetPath.replace(/'/g, "''");
  db.exec(`VACUUM INTO '${escaped}'`);
  const sizeBytes = statSync(targetPath).size;
  if (opts.keep !== undefined) pruneBackups(opts.dir, opts.keep);
  return { path: targetPath, sizeBytes, durationMs: Date.now() - start };
}

export function getLatestBackupInfo(dir: string = trySafeBackupDir()): {
  last_backup_at: string | null;
  age_seconds: number | null;
  location: string | null;
} {
  if (dir === "") return { last_backup_at: null, age_seconds: null, location: null };
  const list = listBackups(dir);
  if (list.length === 0) return { last_backup_at: null, age_seconds: null, location: null };
  const latest = list[0];
  return {
    last_backup_at: new Date(latest.mtimeMs).toISOString(),
    age_seconds: Math.floor((Date.now() - latest.mtimeMs) / 1000),
    location: latest.path,
  };
}

function trySafeBackupDir(): string {
  try {
    return defaultBackupDir();
  } catch {
    return "";
  }
}

export function parseIntervalHours(raw: string | undefined): number | null {
  if (!raw) return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  const ms = n * 3_600_000;
  if (ms < MIN_INTERVAL_MS || ms > MAX_INTERVAL_MS) return null;
  return n;
}

let intervalHandle: ReturnType<typeof setInterval> | null = null;
let cycleRunning = false;

export async function runScheduledBackup(keep: number = DEFAULT_KEEP_BACKUPS): Promise<void> {
  if (cycleRunning) {
    writeLog("[db-backup] previous cycle still running; skipping this tick");
    return;
  }
  cycleRunning = true;
  try {
    const dir = defaultBackupDir();
    const result = runBackup({ dir, keep });
    writeLog(`[db-backup] wrote ${result.path} (${result.sizeBytes}B in ${result.durationMs}ms)`);
  } catch (e) {
    writeError("[db-backup] cycle failed:", e instanceof Error ? e.message : e);
  } finally {
    cycleRunning = false;
  }
}

export function startBackupScheduler(): void {
  const raw = process.env.MOOR_DB_BACKUP_INTERVAL_HOURS;
  if (!raw) return;
  const hours = parseIntervalHours(raw);
  if (hours === null) {
    writeWarn(
      `[db-backup] ignored MOOR_DB_BACKUP_INTERVAL_HOURS=${raw}: ` +
        `must be a positive number between ${MIN_HOURS} and ${MAX_HOURS} hours`,
    );
    return;
  }
  const intervalMs = hours * 3_600_000;
  writeLog(
    `[db-backup] enabled: snapshot every ${hours}h, keeping ${DEFAULT_KEEP_BACKUPS} most recent`,
  );
  intervalHandle = setInterval(() => {
    void runScheduledBackup();
  }, intervalMs);
}

export function stopBackupScheduler(): void {
  if (intervalHandle !== null) {
    clearInterval(intervalHandle);
    intervalHandle = null;
  }
}

export function _setBackupCycleRunningForTest(value: boolean): void {
  cycleRunning = value;
}
