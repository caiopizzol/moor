process.env.MOOR_DB_PATH = ":memory:";

import { beforeEach, describe, expect, test } from "bun:test";

const { default: db, requireRow } = await import("./db");
const { disableDrain, enableDrain } = await import("./drain");
const { tickInner } = await import("./cron");

describe("#79 cron tick during drain", () => {
  beforeEach(() => {
    db.query("DELETE FROM runs").run();
    db.query("DELETE FROM crons").run();
    db.query("DELETE FROM projects").run();
    disableDrain();
  });

  test("drain on + matching cron → synthetic skip row, not real exec", async () => {
    const p = requireRow(
      db
        .query<
          {
            id: number;
          },
          import("bun:sqlite").SQLQueryBindings[]
        >("INSERT INTO projects (name) VALUES ('p') RETURNING id")
        .get(),
    );
    const c = requireRow(
      db
        .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
          "INSERT INTO crons (project_id, name, schedule, command) VALUES (?, 'c', '* * * * *', 'echo hi') RETURNING id",
        )
        .get(p.id),
    );

    enableDrain({ reason: "upgrading to 0.34", ttl_minutes: 30 });
    await tickInner();

    const rows = db
      .query<
        {
          stderr: string;
          finished_at: string | null;
          finished_at_ms: number | null;
          started_at_ms: number | null;
          exit_code: number | null;
          duration_ms: number | null;
        },
        import("bun:sqlite").SQLQueryBindings[]
      >("SELECT * FROM runs WHERE cron_id = ? ORDER BY id DESC")
      .all(c.id);
    expect(rows.length).toBe(1);
    const [row] = rows;
    if (!row) throw new Error("expected a drained run row");
    expect(row.stderr).toContain("skipped due to drain");
    expect(row.stderr).toContain("upgrading to 0.34");
    expect(row.exit_code).toBe(-1);
    expect(row.finished_at).not.toBeNull();
    expect(row.finished_at_ms).not.toBeNull();
    expect(row.started_at_ms).not.toBeNull();

    expect(row.duration_ms).toBe(0);
  });

  test("drain off → no synthetic skip row written (regular tick path takes over)", async () => {
    const p = requireRow(
      db
        .query<
          {
            id: number;
          },
          import("bun:sqlite").SQLQueryBindings[]
        >("INSERT INTO projects (name) VALUES ('p') RETURNING id")
        .get(),
    );
    db.query(
      "INSERT INTO crons (project_id, name, schedule, command) VALUES (?, 'c', '* * * * *', 'echo hi')",
    ).run(p.id);

    await tickInner();

    const rows = db
      .query<{ stderr: string }, import("bun:sqlite").SQLQueryBindings[]>("SELECT stderr FROM runs")
      .all();

    for (const r of rows) {
      expect(r.stderr).not.toContain("skipped due to drain");
    }
  });
});
