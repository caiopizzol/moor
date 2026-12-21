process.env.MOOR_DB_PATH = ":memory:";

import { beforeEach, describe, expect, test } from "bun:test";

let observedTimeout: number | undefined;

const { default: db, requireRow } = await import("./db");
const { runCron } = await import("./cron");

describe("cron timeout execution", () => {
  beforeEach(() => {
    observedTimeout = undefined;
    db.query("DELETE FROM runs").run();
    db.query("DELETE FROM crons").run();
    db.query("DELETE FROM projects").run();
  });

  test("passes the cron's configured timeout to the container exec", async () => {
    const project = requireRow(
      db
        .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
          "INSERT INTO projects (name) VALUES ('pipeline') RETURNING id",
        )
        .get(),
    );
    const cron = requireRow(
      db
        .query<
          {
            id: number;
            project_id: number;
            name: string;
            schedule: string;
            command: string;
            timeout_ms: number;
            enabled: number;
          },
          import("bun:sqlite").SQLQueryBindings[]
        >(
          `INSERT INTO crons (project_id, name, schedule, command, timeout_ms)
         VALUES (?, 'refresh', '30 7 * * *', 'run-pipeline', 86400000)
         RETURNING *`,
        )
        .get(project.id),
    );

    await runCron(cron, "container-id", async (_containerId, _command, opts) => {
      observedTimeout = opts?.timeout_ms;
      opts?.onExecId?.("exec-1");
      return { exitCode: 0, stdout: "ok", stderr: "" };
    });

    expect(observedTimeout).toBe(86_400_000);
    const run = requireRow(
      db
        .query<
          {
            exit_code: number;
            stdout: string;
          },
          import("bun:sqlite").SQLQueryBindings[]
        >("SELECT exit_code, stdout FROM runs WHERE cron_id = ?")
        .get(cron.id),
    );
    expect(run).toEqual({ exit_code: 0, stdout: "ok" });
  });
});
