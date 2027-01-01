import { copyFileSync, lstatSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isBackupFile, listBackups, validateSnapshot } from "./db-snapshot";
import { writeLog } from "./log";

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
    renameSync(staged, live);
    rmSync(`${live}-wal`, { force: true });
    rmSync(`${live}-shm`, { force: true });
    renameSync(join(staging, "moor-routes"), join(dir, "moor-routes"));
    await ensureRoutesFile(dir);
    writeLog(await Bun.file(join(dir, "moor-routes")).text());
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
