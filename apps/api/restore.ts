import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, lstatSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isBackupFile, listBackups, validateSnapshot } from "./db-snapshot";
import { writeLog, writeWarn } from "./log";

function saveRecentWrites(path: string): void {
  if (!existsSync(path)) return;
  try {
    const previous = new Database(path, { readwrite: true, create: false });
    try {
      previous.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } finally {
      previous.close();
    }
  } catch (error) {
    writeWarn(`[restore] couldn't read the previous database: ${String(error)}`);
  }
}

const live = process.env.MOOR_DB_PATH ?? join(import.meta.dir, "..", "..", "data", "moor.db");
const dir = dirname(live);
const name = process.argv[2];

if (!name) {
  for (const entry of listBackups(dir)) writeLog(basename(entry.path));
} else {
  const source = join(dir, name);
  if (!isBackupFile(name) || !lstatSync(source).isFile()) throw new Error("Invalid backup name");
  const staging = mkdtempSync(join(dir, ".restore-"));
  try {
    const staged = join(staging, "moor.db");
    copyFileSync(source, staged);
    validateSnapshot(staged);
    process.env.MOOR_DB_PATH = staged;
    const { default: db } = await import("./db");
    const { ensureRoutesFile, writeCaddyRoutes } = await import("./caddy");
    try {
      await writeCaddyRoutes(staging);
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } finally {
      db.close();
    }
    saveRecentWrites(live);
    rmSync(join(dir, "moor-routes"), { force: true });
    rmSync(`${live}-wal`, { force: true });
    rmSync(`${live}-shm`, { force: true });
    renameSync(staged, live);
    renameSync(join(staging, "moor-routes"), join(dir, "moor-routes"));
    await ensureRoutesFile(dir);
    writeLog(await Bun.file(join(dir, "moor-routes")).text());
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
