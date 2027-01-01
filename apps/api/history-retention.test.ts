process.env.MOOR_DB_PATH = ":memory:";

import { beforeEach, describe, expect, test } from "bun:test";

const { default: db, requireRow } = await import("./db");
const { pruneHistory, resolveRetentionDays, runRetention } = await import("./history-retention");

function makeProject(name: string): number {
  const row = requireRow(
    db
      .query<
        {
          id: number;
        },
        import("bun:sqlite").SQLQueryBindings[]
      >("INSERT INTO projects (name) VALUES (?) RETURNING id")
      .get(name),
  );
  return row.id;
}

beforeEach(() => {
  db.query("DELETE FROM project_resource_samples").run();
  db.query("DELETE FROM project_events").run();
  db.query("DELETE FROM projects").run();
});

describe("resolveRetentionDays", () => {
  test("defaults to 30 for unset/invalid; never disables", () => {
    expect(resolveRetentionDays(undefined)).toBe(30);
    expect(resolveRetentionDays("")).toBe(30);
    expect(resolveRetentionDays("0")).toBe(30);
    expect(resolveRetentionDays("-5")).toBe(30);
    expect(resolveRetentionDays("abc")).toBe(30);
    expect(resolveRetentionDays("7")).toBe(7);
  });
});

describe("pruneHistory", () => {
  test("deletes samples and events older than the cutoff, keeps newer", () => {
    const id = makeProject("p1");
    db.query(
      "INSERT INTO project_resource_samples (project_id, container_id, sampled_at_ms, status) VALUES (?, 'c', 100, 'running')",
    ).run(id);
    db.query(
      "INSERT INTO project_resource_samples (project_id, container_id, sampled_at_ms, status) VALUES (?, 'c', 5000, 'running')",
    ).run(id);
    db.query(
      "INSERT INTO project_events (project_id, container_id, occurred_at_ms, source, action, created_at_ms) VALUES (?, 'c', 100, 'poll', 'live:running', 100)",
    ).run(id);
    db.query(
      "INSERT INTO project_events (project_id, container_id, occurred_at_ms, source, action, created_at_ms) VALUES (?, 'c', 5000, 'poll', 'live:stopped', 5000)",
    ).run(id);

    const removed = pruneHistory(1000);
    expect(removed.samples).toBe(1);
    expect(removed.events).toBe(1);

    const sampleCount = requireRow(
      db
        .query<
          {
            n: number;
          },
          import("bun:sqlite").SQLQueryBindings[]
        >("SELECT COUNT(*) n FROM project_resource_samples")
        .get(),
    );
    expect(sampleCount.n).toBe(1);
  });

  test("runRetention computes cutoff from now - days", () => {
    const id = makeProject("p1");
    const now = 1_000_000_000;
    const dayMs = 24 * 60 * 60 * 1000;

    db.query(
      "INSERT INTO project_resource_samples (project_id, container_id, sampled_at_ms, status) VALUES (?, 'c', ?, 'running')",
    ).run(id, now - 40 * dayMs);
    db.query(
      "INSERT INTO project_resource_samples (project_id, container_id, sampled_at_ms, status) VALUES (?, 'c', ?, 'running')",
    ).run(id, now - 5 * dayMs);

    runRetention(30, now);
    const left = requireRow(
      db
        .query<{ n: number }, import("bun:sqlite").SQLQueryBindings[]>(
          "SELECT COUNT(*) n FROM project_resource_samples",
        )
        .get(),
    );
    expect(left.n).toBe(1);
  });
});

test("prunes finished jobs but keeps active work and the latest finished deploy per project", () => {
  const first = makeProject("first");
  const second = makeProject("second");
  const { id: cron } = requireRow(
    db
      .query<{ id: number }, [number]>(
        "INSERT INTO crons(project_id,name,schedule,command) VALUES (?, 'hourly', '0 * * * *', 'true') RETURNING id",
      )
      .get(first),
  );
  const run = (
    project: number,
    start: number,
    finish: number | null,
    cronId: number | null = null,
  ) =>
    requireRow(
      db
        .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(`
    INSERT INTO runs(project_id, started_at_ms, finished_at, finished_at_ms, cron_id, stdout_total_bytes)
    VALUES(?, ?, datetime(? / 1000,'unixepoch'), ?, ?, ?) RETURNING id`)
        .get(project, start, finish, finish, cronId, cronId === null ? 0 : null),
    ).id;
  const latest = run(first, 30, 40);
  run(first, 10, 20);
  const other = run(second, 10, 20);
  run(first, 45, 50, cron);
  const active = run(first, 60, null);
  const running = run(first, 70, null, cron);
  const recent = run(first, 90, 100, cron);
  db.query(`INSERT INTO exec_runs(project_id,command,timeout_ms,state,finished_at) VALUES
    (?, 'old', 100, 'error', datetime(0,'unixepoch')),
    (?, 'active', 100, 'running', NULL),
    (?, 'recent', 100, 'exited', datetime(1,'unixepoch'))`).run(first, first, first);
  pruneHistory(100);
  expect(
    db
      .query<{ id: number }, []>("SELECT id FROM runs ORDER BY id")
      .all()
      .map((r) => r.id),
  ).toEqual([latest, other, active, running, recent]);
  expect(
    db
      .query<{ command: string }, []>("SELECT command FROM exec_runs ORDER BY id")
      .all()
      .map((r) => r.command),
  ).toEqual(["active", "recent"]);
  expect(resolveRetentionDays("0.5")).toBe(30);
});
