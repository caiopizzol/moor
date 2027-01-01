import { copyFileSync, lstatSync, renameSync, rmSync } from "node:fs";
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
  const staged = join(dir, `.restore-${crypto.randomUUID()}`);
  try {
    copyFileSync(source, staged);
    validateSnapshot(staged);
    renameSync(staged, live);
    rmSync(`${live}-wal`, { force: true });
    rmSync(`${live}-shm`, { force: true });
  } finally {
    rmSync(staged, { force: true });
  }

  const { ensureRoutesFile, writeCaddyRoutes } = await import("./caddy");
  await ensureRoutesFile(dir);
  await writeCaddyRoutes(dir);
  writeLog(await Bun.file(join(dir, "moor-routes")).text());
}
