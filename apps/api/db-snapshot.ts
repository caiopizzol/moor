import { Database, SQLiteError } from "bun:sqlite";
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";

export const BACKUP_FILE_PREFIX = "moor.db.backup-";

export function isBackupFile(name: string): boolean {
  return name.startsWith(BACKUP_FILE_PREFIX) && /^\d+$/.test(name.slice(BACKUP_FILE_PREFIX.length));
}

export function validateSnapshot(path: string): void {
  const snapshot = new Database(path, { readonly: true });
  try {
    const check = snapshot.query<{ integrity_check: string }, []>("PRAGMA integrity_check").get();
    if (check?.integrity_check !== "ok") throw new Error("SQLite integrity check failed");
    const tables = snapshot
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all();
    for (const name of ["projects", "crons", "runs", "auth", "env_vars", "port_mappings"]) {
      if (!tables.some((row) => row.name === name)) throw new Error(`Missing Moor table: ${name}`);
    }
  } finally {
    snapshot.close();
  }
}

export type BackupEntry = { path: string; mtimeMs: number; sizeBytes: number };

const checked = new Map<string, { signature: string; valid: boolean }>();

export function listBackups(dir: string): BackupEntry[] {
  return backupCandidates(dir).filter(isVerified);
}

export function latestBackup(dir: string): BackupEntry | undefined {
  return backupCandidates(dir).find(isVerified);
}

type Candidate = BackupEntry & { signature: string };

function backupCandidates(dir: string): Candidate[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const candidates: Candidate[] = [];
  for (const name of names) {
    if (!isBackupFile(name)) continue;
    const path = join(dir, name);
    try {
      const s = lstatSync(path);
      if (!s.isFile() || !s.size) continue;
      const signature = `${s.ino}:${s.size}:${s.ctimeMs}:${s.mtimeMs}`;
      candidates.push({ path, mtimeMs: s.mtimeMs, sizeBytes: s.size, signature });
    } catch {}
  }
  return candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function isDamaged(error: unknown): boolean {
  return !(error instanceof SQLiteError) || /^SQLITE_(CORRUPT|NOTADB)/.test(error.code ?? "");
}

function isVerified({ path, signature }: Candidate): boolean {
  const known = checked.get(path);
  if (known?.signature === signature) return known.valid;
  let valid = true;
  try {
    validateSnapshot(path);
  } catch (error) {
    if (!isDamaged(error)) return false;
    valid = false;
  }
  if (checked.size >= 64) checked.clear();
  checked.set(path, { signature, valid });
  return valid;
}
