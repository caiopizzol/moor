import { Database } from "bun:sqlite";
import {
  copyFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

const testRoot = mkdtempSync(join(tmpdir(), "moor-db-backup-test-"));
const testDbPath = join(testRoot, "moor.db");
process.env.MOOR_DB_PATH = testDbPath;

import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";

const { default: db } = await import("./db");
const {
  BACKUP_FILE_PREFIX,
  DEFAULT_KEEP_BACKUPS,
  backupFilename,
  defaultBackupDir,
  getLatestBackupInfo,
  isBackupFile,
  listBackups,
  parseIntervalHours,
  pruneBackups,
  runBackup,
  runScheduledBackup,
} = await import("./db-backup");
const { ensureRoutesFile } = await import("./caddy");

afterAll(() => {
  rmSync(testRoot, { recursive: true, force: true });
});

describe("#90 pure helpers", () => {
  test("backupFilename uses the BACKUP_FILE_PREFIX + epoch ms", () => {
    expect(backupFilename(1748097912123)).toBe(`${BACKUP_FILE_PREFIX}1748097912123`);
  });

  test("isBackupFile matches only the documented prefix", () => {
    expect(isBackupFile(`${BACKUP_FILE_PREFIX}123`)).toBe(true);
    expect(isBackupFile("moor.db")).toBe(false);
    expect(isBackupFile("moor.db-wal")).toBe(false);
    expect(isBackupFile("backup-of-something-else")).toBe(false);
  });

  test("defaultBackupDir resolves to the dirname of MOOR_DB_PATH", () => {
    expect(defaultBackupDir()).toBe(testRoot);
  });

  test("parseIntervalHours edge cases", () => {
    expect(parseIntervalHours(undefined)).toBeNull();
    expect(parseIntervalHours("")).toBeNull();
    expect(parseIntervalHours("not-a-number")).toBeNull();
    expect(parseIntervalHours("0")).toBeNull();
    expect(parseIntervalHours("-1")).toBeNull();
    expect(parseIntervalHours("0.001")).toBeNull();
    expect(parseIntervalHours("99999")).toBeNull();
    expect(parseIntervalHours("24")).toBe(24);
    expect(parseIntervalHours("0.5")).toBe(0.5);
  });
});

describe("#90 runBackup against a file-backed bun:sqlite DB", () => {
  beforeEach(() => {
    for (const b of listBackups(testRoot)) rmSync(b.path);
  });

  test("VACUUM INTO writes a valid SQLite file with the projects schema", () => {
    db.query("INSERT INTO projects (name) VALUES ('snapshot-witness')").run();
    const result = runBackup({ dir: testRoot });
    expect(result.path.startsWith(join(testRoot, BACKUP_FILE_PREFIX))).toBe(true);
    expect(result.sizeBytes).toBeGreaterThan(0);
    expect(result.durationMs).toBeGreaterThanOrEqual(0);

    const st = statSync(result.path);
    expect(st.isFile()).toBe(true);
    expect(st.size).toBe(result.sizeBytes);
  });

  test("listBackups returns newest first; non-backup files are skipped", () => {
    runBackup({ dir: testRoot });

    Bun.sleepSync(20);
    runBackup({ dir: testRoot });
    writeFileSync(join(testRoot, "not-a-backup.txt"), "x");

    const list = listBackups(testRoot);
    expect(list.length).toBe(2);
    const [newest, oldest] = list;
    if (!newest || !oldest) throw new Error("expected two backups");
    expect(newest.mtimeMs).toBeGreaterThanOrEqual(oldest.mtimeMs);
    for (const b of list) {
      const fileName = b.path.split("/").pop();
      expect(fileName).toBeString();
      if (fileName) expect(isBackupFile(fileName)).toBe(true);
    }
  });

  test("pruneBackups deletes everything past `keep`, returns removed paths", () => {
    for (let i = 0; i < 5; i++) {
      runBackup({ dir: testRoot });
      Bun.sleepSync(5);
    }
    expect(listBackups(testRoot).length).toBe(5);
    const removed = pruneBackups(testRoot, 2);
    expect(removed.length).toBe(3);
    expect(listBackups(testRoot).length).toBe(2);
  });

  test("runBackup with `keep` prunes inline after writing", () => {
    for (let i = 0; i < 3; i++) {
      runBackup({ dir: testRoot });
      Bun.sleepSync(5);
    }
    runBackup({ dir: testRoot, keep: 2 });
    expect(listBackups(testRoot).length).toBe(2);
  });

  test("listBackups on a non-existent dir returns []", () => {
    expect(listBackups(join(testRoot, "does-not-exist"))).toEqual([]);
  });
});

describe("#90 getLatestBackupInfo", () => {
  beforeEach(() => {
    for (const b of listBackups(testRoot)) rmSync(b.path);
  });

  test("no backups → null shape (preserves the v1 contract from #78)", () => {
    expect(getLatestBackupInfo(testRoot)).toEqual({
      last_backup_at: null,
      age_seconds: null,
      location: null,
    });
  });

  test("one backup → age_seconds close to 0, location set", () => {
    const result = runBackup({ dir: testRoot });
    const info = getLatestBackupInfo(testRoot);
    expect(info.location).toBe(result.path);
    expect(info.last_backup_at).not.toBeNull();
    expect(info.age_seconds).not.toBeNull();
    expect(info.age_seconds).toBeNumber();
    if (typeof info.age_seconds === "number") expect(info.age_seconds).toBeLessThan(5);
  });

  test("picks the newest backup when multiple exist", () => {
    const first = runBackup({ dir: testRoot });
    Bun.sleepSync(20);
    const second = runBackup({ dir: testRoot });
    const info = getLatestBackupInfo(testRoot);
    expect(info.location).toBe(second.path);
    expect(info.location).not.toBe(first.path);
  });
});

describe("#90 runScheduledBackup", () => {
  beforeEach(() => {
    for (const b of listBackups(testRoot)) rmSync(b.path);
  });

  test("happy path writes a snapshot with default retention", () => {
    runScheduledBackup(DEFAULT_KEEP_BACKUPS);
    expect(listBackups(testRoot).length).toBe(1);
  });

  test("retention is enforced — old snapshots get pruned each cycle", () => {
    for (let i = 0; i < 4; i++) {
      runBackup({ dir: testRoot });
      Bun.sleepSync(5);
    }
    runScheduledBackup(2);
    expect(listBackups(testRoot).length).toBe(2);
  });
});

test("incomplete snapshots cannot displace a valid backup in status or retention", () => {
  const dir = mkdtempSync(join(testRoot, "interrupted-"));
  const valid = runBackup({ dir });
  Bun.sleepSync(5);
  writeFileSync(join(dir, backupFilename(10)), "");
  writeFileSync(join(dir, backupFilename(11)), "corrupt");
  const unrelated = new Database(join(dir, backupFilename(12)), { create: true });
  unrelated.exec("CREATE TABLE unrelated (id INTEGER)");
  unrelated.close();
  copyFileSync(valid.path, valid.path + ".part");
  expect(getLatestBackupInfo(dir).location).toBe(valid.path);
  expect(pruneBackups(dir, 1)).toEqual([]);
  expect(listBackups(dir).map((b) => b.path)).toEqual([valid.path]);
  expect(readdirSync(dir)).toHaveLength(5);
});

test("a failed snapshot is never published or counted towards retention", () => {
  const dir = mkdtempSync(join(testRoot, "failed-"));
  const valid = runBackup({ dir });
  Bun.sleepSync(5);
  db.exec("ALTER TABLE auth RENAME TO hidden_auth");
  try {
    expect(() => runBackup({ dir, keep: 1 })).toThrow();
    expect(readdirSync(dir)).toEqual([basename(valid.path)]);
  } finally {
    db.exec("ALTER TABLE hidden_auth RENAME TO auth");
  }
});

test("a snapshot left behind by a killed process is replaced by the next backup", () => {
  const dir = mkdtempSync(join(testRoot, "killed-"));
  const script = `
    const { default: db } = await import("./db");
    const fs = await import("node:fs");
    const { mock } = await import("bun:test");
    mock.module("node:fs", () => ({ ...fs, linkSync: () => process.kill(process.pid, "SIGKILL") }));
    const { runBackup } = await import("./db-backup");
    runBackup({ dir: process.env.KILLED_DIR });
  `;
  const child = Bun.spawnSync([process.execPath, "-e", script], {
    cwd: import.meta.dir,
    env: { ...process.env, MOOR_DB_PATH: join(dir, "moor.db"), KILLED_DIR: dir },
  });
  expect(child.signalCode).toBe("SIGKILL");
  const leftovers = () => readdirSync(dir).filter((name) => !name.startsWith("moor.db"));
  expect(leftovers()).toHaveLength(1);
  expect(getLatestBackupInfo(dir).location).toBeNull();
  const next = runBackup({ dir });
  expect(leftovers()).toEqual([]);
  expect(getLatestBackupInfo(dir).location).toBe(next.path);
});

test("backup status checks no older snapshot once the newest is valid", () => {
  const dir = mkdtempSync(join(testRoot, "newest-"));
  runBackup({ dir });
  Bun.sleepSync(5);
  const newest = runBackup({ dir });
  const opened = spyOn(Database.prototype, "query");
  try {
    expect(getLatestBackupInfo(dir).location).toBe(newest.path);
    const checks = opened.mock.calls.filter(([sql]) => sql === "PRAGMA integrity_check");
    expect(checks).toHaveLength(1);
  } finally {
    opened.mockRestore();
  }
});

test("offline restore validates first and rebuilds managed routes without replacing custom config", () => {
  const dir = mkdtempSync(join(testRoot, "restore-"));
  const live = join(dir, "moor.db");
  const routes = join(dir, "moor-routes");
  const config = join(dir, "Caddyfile");
  const restore = (...names: string[]) =>
    Bun.spawnSync([process.execPath, join(import.meta.dir, "restore.ts"), ...names], {
      env: { ...process.env, MOOR_DB_PATH: live },
    });
  writeFileSync(live, "keep this database");
  writeFileSync(routes, "new.example.com");
  writeFileSync(config, "custom configuration");
  writeFileSync(join(dir, backupFilename(1)), "");
  expect(restore(backupFilename(1)).success).toBe(false);
  expect(readFileSync(live, "utf8")).toBe("keep this database");
  expect(readFileSync(routes, "utf8")).toBe("new.example.com");
  db.query(
    "INSERT INTO projects(name,domain,domain_port) VALUES ('restore-app','old.example.com',8080)",
  ).run();
  const valid = runBackup({ dir });
  expect(restore().stdout.toString().trim()).toBe(basename(valid.path));
  const incompatible = backupFilename(2);
  copyFileSync(valid.path, join(dir, incompatible));
  const broken = new Database(join(dir, incompatible));
  broken.exec("ALTER TABLE projects RENAME COLUMN domain_port TO unknown_port");
  broken.close();
  expect(restore(incompatible).success).toBe(false);
  expect(readFileSync(live, "utf8")).toBe("keep this database");
  expect(readFileSync(routes, "utf8")).toBe("new.example.com");
  const result = restore(basename(valid.path));
  if (!result.success) throw new Error(result.stderr.toString());
  expect(readFileSync(routes, "utf8")).toContain("old.example.com");
  expect(readFileSync(routes, "utf8")).toContain("moor-restore-app:8080");
  expect(readFileSync(routes, "utf8")).not.toContain("new.example.com");
  expect(readFileSync(config, "utf8")).toBe("custom configuration");
  rmSync(routes);
  rmSync(config);
  expect(restore(basename(valid.path)).success).toBe(true);
  expect(readFileSync(routes, "utf8")).toContain("old.example.com");
  expect(readFileSync(config, "utf8")).toContain("import /app/data/moor-routes");
});

function tablesAfterKilledRestore(moment: "before" | "after"): string[] {
  const dir = mkdtempSync(join(testRoot, `killed-${moment}-`));
  const live = join(dir, "moor.db");
  const snapshot = runBackup({ dir });
  writeFileSync(join(dir, "moor-routes"), "stale.example.com");
  const previous = new Database(join(dir, "previous.db"), { create: true });
  previous.exec("PRAGMA journal_mode = WAL");
  previous.exec("CREATE TABLE previous_only (id INTEGER)");
  copyFileSync(join(dir, "previous.db"), live);
  copyFileSync(join(dir, "previous.db-wal"), `${live}-wal`);
  previous.close();
  const preload = join(dir, "kill-at-rename.ts");
  writeFileSync(
    preload,
    `import { mock } from "bun:test";
     const fs = { ...(await import("node:fs")) };
     mock.module("node:fs", () => ({
       ...fs,
       renameSync: (from: string, to: string) => {
         if (${moment === "after"}) fs.renameSync(from, to);
         process.kill(process.pid, "SIGKILL");
       },
     }));`,
  );
  const child = Bun.spawnSync(
    [
      process.execPath,
      "--preload",
      preload,
      join(import.meta.dir, "restore.ts"),
      basename(snapshot.path),
    ],
    { env: { ...process.env, MOOR_DB_PATH: live } },
  );
  expect(child.signalCode).toBe("SIGKILL");
  expect(existsSync(join(dir, "moor-routes"))).toBe(false);
  const database = new Database(live);
  const tables = database
    .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all()
    .map((row) => row.name);
  database.close();
  return tables;
}

test("a restore killed right after the swap leaves the snapshot, not the previous database", () => {
  const tables = tablesAfterKilledRestore("after");
  expect(tables).toContain("projects");
  expect(tables).not.toContain("previous_only");
});

test("a restore killed right before the swap keeps the previous database's latest writes", () => {
  expect(tablesAfterKilledRestore("before")).toEqual(["previous_only"]);
});

test("startup rebuilds missing routes from the database", async () => {
  const dir = mkdtempSync(join(testRoot, "routes-"));
  db.query(
    "INSERT INTO projects(name,domain,domain_port) VALUES ('rebuilt-app','rebuilt.example.com',8080)",
  ).run();
  await ensureRoutesFile(dir);
  expect(readFileSync(join(dir, "moor-routes"), "utf8")).toContain("rebuilt.example.com");
});

test("a backup locked during one check counts again once the lock is gone", () => {
  const dir = mkdtempSync(join(testRoot, "locked-"));
  const backup = runBackup({ dir });
  const lock = new Database(backup.path);
  try {
    lock.exec("BEGIN EXCLUSIVE");
    expect(getLatestBackupInfo(dir).location).toBeNull();
    lock.exec("ROLLBACK");
    expect(getLatestBackupInfo(dir).location).toBe(backup.path);
  } finally {
    lock.close();
  }
});

test("a damaged backup is checked once, not on every status request", () => {
  const dir = mkdtempSync(join(testRoot, "damaged-"));
  writeFileSync(join(dir, backupFilename(1)), "not a database".repeat(1000));
  const opened = spyOn(Database.prototype, "query");
  try {
    expect(getLatestBackupInfo(dir).location).toBeNull();
    const checks = opened.mock.calls.length;
    expect(checks).toBeGreaterThan(0);
    expect(getLatestBackupInfo(dir).location).toBeNull();
    expect(opened.mock.calls.length).toBe(checks);
  } finally {
    opened.mockRestore();
  }
});
