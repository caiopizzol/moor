process.env.MOOR_DB_PATH = ":memory:";

import { beforeEach, expect, test } from "bun:test";
import { z } from "zod";

const { activeRuns, startCron, stopCronRun, interruptActiveRuns } = await import("../cron");
const { default: db, requireRow } = await import("../db");
const { handleCrons } = await import("./crons");
const { handleRuns } = await import("./runs");

beforeEach(() => {
  db.query("DELETE FROM runs").run();
  db.query("DELETE FROM crons").run();
  db.query("DELETE FROM projects").run();
});

function fixture() {
  const project = requireRow(
    db
      .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
        "INSERT INTO projects (name, container_id) VALUES ('worker', 'container') RETURNING id",
      )
      .get(),
  );
  return requireRow(
    db
      .query<Parameters<typeof startCron>[0], import("bun:sqlite").SQLQueryBindings[]>(
        "INSERT INTO crons (project_id, name, schedule, command) VALUES (?, 'task', '* * * * *', 'echo task') RETURNING *",
      )
      .get(project.id),
  );
}

test("cron completion preserves the shutdown terminal record", async () => {
  const gate = Promise.withResolvers<void>();
  const handle = startCron(fixture(), "container", async () => {
    await gate.promise;
    return { exitCode: 0, stdout: "late output", stderr: "" };
  });
  interruptActiveRuns();
  const terminal = db.query("SELECT * FROM runs WHERE id = ?").get(handle.runId);
  gate.resolve();
  await handle.completion;
  expect(terminal).toMatchObject({
    exit_code: -1,
    stderr: "[moor shutting down; cron run aborted]",
  });
  expect(db.query("SELECT * FROM runs WHERE id = ?").get(handle.runId)).toEqual(terminal);
  expect(activeRuns.has(handle.runId)).toBe(false);
});

test("shutdown keeps the output a cron had already written", async () => {
  const gate = Promise.withResolvers<void>();
  const handle = startCron(fixture(), "container", async (_id, _cmd, opts) => {
    opts?.output?.onStdout(Buffer.from("step 1 done\n"));
    opts?.output?.onStderr(Buffer.from("slow disk"));
    await gate.promise;
    return { exitCode: 0, stdout: "", stderr: "" };
  });
  interruptActiveRuns();
  const row = db.query("SELECT * FROM runs WHERE id = ?").get(handle.runId);
  gate.resolve();
  await handle.completion;
  expect(row).toMatchObject({
    exit_code: -1,
    stdout: "step 1 done\n",
    stdout_total_bytes: 12,
    stderr: "slow disk\n[moor shutting down; cron run aborted]",
    stderr_total_bytes: 48,
  });
});

test("cron cancellation preserves kill outcomes and shares concurrent stop attempts", async () => {
  for (const scenario of [
    "clean",
    "survivors",
    "resolved-survivors",
    "unknown",
    "throws",
    "pre-exec",
  ]) {
    const handle = startCron(fixture(), "container", async (_id, _command, options) => {
      if (scenario !== "pre-exec") options?.onExecId?.("exec-1");
      await new Promise<void>((resolve, reject) =>
        options?.signal?.addEventListener(
          "abort",
          () => (scenario === "resolved-survivors" ? resolve() : reject(new Error("aborted"))),
          {
            once: true,
          },
        ),
      );
      return { exitCode: 0, stdout: "", stderr: "" };
    });
    const gate = Promise.withResolvers<void>();
    let calls = 0;
    const stop = (id: number) =>
      stopCronRun(id, async (execId) => {
        calls++;
        expect(execId).toBe("exec-1");
        await gate.promise;
        if (scenario === "throws") throw new Error("kill unavailable");
        return {
          ok: scenario === "clean",
          sentTo: "42",
          live: scenario.includes("survivors") ? 2 : 0,
        };
      });
    const req = new Request(`http://localhost/api/runs/${handle.runId}/stop`, { method: "POST" });
    const first = handleRuns(req, new URL(req.url), stop);
    const second = handleRuns(req, new URL(req.url), stop);
    gate.resolve();
    const [response, duplicate] = await Promise.all([first, second]);
    await handle.completion;
    expect(response?.status).toBe(scenario === "clean" ? 200 : 409);
    if (!response) throw new Error("expected stop response");
    const body = await response.json();
    expect(await duplicate?.json()).toEqual(body);
    expect(body).toMatchObject({
      ok: scenario === "clean",
      result: scenario === "clean" ? "cancelled_cron" : "cron_kill_incomplete",
    });
    expect(calls).toBe(scenario === "pre-exec" ? 0 : 1);
    const row = requireRow(
      db
        .query<
          { exit_code: number; stderr: string; finished_at: string },
          import("bun:sqlite").SQLQueryBindings[]
        >("SELECT exit_code, stderr, finished_at FROM runs WHERE id = ?")
        .get(handle.runId),
    );
    expect(row.exit_code).toBe(-1);
    expect(row.finished_at).toBeString();
    expect(row.stderr).toContain(
      scenario === "clean" ? "Stopped by user" : "process state unknown",
    );
    if (scenario.includes("survivors")) {
      expect(body).toMatchObject({ live_remaining: 2 });
      expect(row.stderr).toContain("2 known survivor(s)");
    }
    expect(activeRuns.has(handle.runId)).toBe(false);
    db.query("DELETE FROM runs").run();
    db.query("DELETE FROM crons").run();
    db.query("DELETE FROM projects").run();
  }
});

test("manual cron acceptance returns distinct tracked IDs before execution completes", async () => {
  const cron = fixture();
  const pending: Array<{ finish: () => void; completion: Promise<void>; id: number }> = [];
  try {
    for (let index = 0; index < 2; index++) {
      const gate = Promise.withResolvers<void>();
      const req = new Request(`http://localhost/api/crons/${cron.id}/run`, { method: "POST" });
      const response = await handleCrons(req, new URL(req.url), {
        requireLiveContainer: async (project) => {
          expect(project.container_id).toBe("container");
          return { ok: true };
        },
        startCron: (row, container) => {
          const handle = startCron(row, container, async (id, command) => {
            expect(id).toBe("container");
            expect(command).toBe("echo task");
            await gate.promise;
            return { exitCode: 3, stdout: "output", stderr: "failure" };
          });
          pending.push({
            finish: () => gate.resolve(),
            completion: handle.completion,
            id: handle.runId,
          });
          return handle;
        },
      });
      expect(response?.status).toBe(200);
      if (!response) throw new Error("expected cron response");
      const raw = await response.json();
      const body = z.object({ ok: z.boolean(), run_id: z.number() }).parse(raw);
      const tracked = pending[index];
      if (!tracked) throw new Error(`startCron was not called for request ${index}`);
      expect(raw).toEqual({ ok: true, run_id: tracked.id });
      expect(body.run_id).toBeGreaterThan(0);
      expect(activeRuns.has(body.run_id)).toBe(true);
      expect(
        db.query("SELECT cron_id, project_id, finished_at FROM runs WHERE id = ?").get(body.run_id),
      ).toEqual({ cron_id: cron.id, project_id: cron.project_id, finished_at: null });
    }
    expect(pending).toHaveLength(2);
    expect(new Set(pending.map((item) => item.id)).size).toBe(2);
  } finally {
    for (const item of pending) item.finish();
    await Promise.all(pending.map((item) => item.completion));
  }
  for (const item of pending) {
    expect(activeRuns.has(item.id)).toBe(false);
    expect(
      requireRow(
        db
          .query<
            {
              finished_at: string;
            },
            import("bun:sqlite").SQLQueryBindings[]
          >("SELECT finished_at FROM runs WHERE id = ?")
          .get(item.id),
      ).finished_at,
    ).toBeString();
    expect(
      db.query("SELECT exit_code, stdout, stderr FROM runs WHERE id = ?").get(item.id),
    ).toEqual({ exit_code: 3, stdout: "output", stderr: "failure" });
  }
});

test("accepted cron execution errors finalize the returned run and clear active state", async () => {
  const handle = startCron(fixture(), "container", async () => {
    throw new Error("execution unavailable");
  });
  await handle.completion;
  expect(activeRuns.has(handle.runId)).toBe(false);
  expect(db.query("SELECT exit_code, stderr FROM runs WHERE id = ?").get(handle.runId)).toEqual({
    exit_code: -1,
    stderr: "execution unavailable",
  });
  expect(
    requireRow(
      db
        .query<
          {
            finished_at: string;
          },
          import("bun:sqlite").SQLQueryBindings[]
        >("SELECT finished_at FROM runs WHERE id = ?")
        .get(handle.runId),
    ).finished_at,
  ).toBeString();
});

test("cron output is limited per stream with original byte counts", async () => {
  const stdout = "🙂".repeat(100_000);
  const stderr = "x".repeat(100_000);
  const handle = startCron(fixture(), "container", async (_id, _cmd, opts) => {
    if (!opts?.output) throw new Error("missing stream callbacks");
    opts.output.onStdout(Buffer.from(stdout));
    opts.output.onStderr(Buffer.from(stderr));
    return { exitCode: 1, stdout: "", stderr: "" };
  });
  await handle.completion;
  const row = db
    .query<
      { stdout: string; stderr: string; stdout_total_bytes: number; stderr_total_bytes: number },
      [number]
    >("SELECT * FROM runs WHERE id=?")
    .get(handle.runId);
  if (!row) throw new Error("missing run");
  expect(Buffer.byteLength(row.stdout)).toBe(65536);
  expect(row.stderr.length).toBe(65536);
  expect(stdout.endsWith(row.stdout)).toBe(true);
  expect(row.stdout_total_bytes).toBe(Buffer.byteLength(stdout));
  expect(row.stderr_total_bytes).toBe(Buffer.byteLength(stderr));
});

test("a failed cron keeps its partial output and puts the failure on its own line", async () => {
  const handle = startCron(fixture(), "container", async (_id, _cmd, opts) => {
    opts?.output?.onStdout(Buffer.from("partial"));
    opts?.output?.onStderr(Buffer.from("last warning"));
    throw new Error("connection lost");
  });
  await handle.completion;
  const row = db
    .query<{ stdout: string; stderr: string; exit_code: number }, [number]>(
      "SELECT stdout, stderr, exit_code FROM runs WHERE id = ?",
    )
    .get(handle.runId);
  expect(row).toEqual({
    stdout: "partial",
    stderr: "last warning\nconnection lost",
    exit_code: -1,
  });
});
