import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("reopening the database closes interrupted cron runs without blocking updates", () => {
  const dir = mkdtempSync(join(tmpdir(), "moor-cron-"));
  const path = join(dir, "moor.db");
  function boot(): unknown {
    const result = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `import { getActiveWorkCounts } from "./update-status";
        process.stdout.write(JSON.stringify(getActiveWorkCounts()))`,
      ],
      { cwd: import.meta.dir, env: { ...process.env, MOOR_DB_PATH: path } },
    );
    if (!result.success) throw new Error(result.stderr.toString());
    return JSON.parse(result.stdout.toString());
  }
  try {
    boot();
    const seed = new Database(path);
    seed.exec(`
      INSERT INTO projects (name) VALUES ('app');
      INSERT INTO crons (project_id, name, schedule, command) VALUES (1, 'job', '* * * * *', 'true');
      INSERT INTO runs (project_id, cron_id, started_at_ms, stderr) VALUES (1, 1, 1000, 'partial');
      INSERT INTO runs (project_id, cron_id, finished_at, exit_code) VALUES (1, 1, datetime('now'), 0);
      INSERT INTO runs (project_id, cron_id, started_at_ms) VALUES (1, NULL, 1000);
    `);
    seed.close();
    expect(boot()).toMatchObject({ crons_in_flight: 0, builds_in_flight: 0 });
    const reopened = new Database(path, { readonly: true });
    try {
      const row = reopened
        .query<
          {
            finished_at: string;
            finished_at_ms: number;
            duration_ms: number;
            stderr: string;
            stderr_total_bytes: number;
            exit_code: number;
          },
          []
        >("SELECT * FROM runs WHERE id = 1")
        .get();
      if (!row) throw new Error("missing run");
      expect(row.exit_code).toBe(-1);
      expect(Date.parse(row.finished_at)).toBe(row.finished_at_ms);
      expect(row.duration_ms).toBe(row.finished_at_ms - 1000);
      expect(row.stderr).toContain("partial\n");
      expect(row.stderr).toContain("terminal state unknown");
      expect(row.stderr_total_bytes).toBe(Buffer.byteLength(row.stderr));
      expect(reopened.query("SELECT exit_code FROM runs WHERE id = 2").get()).toEqual({
        exit_code: 0,
      });
      expect(reopened.query("SELECT exit_code FROM runs WHERE id = 3").get()).toEqual({
        exit_code: -1,
      });
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
