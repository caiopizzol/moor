process.env.MOOR_DB_PATH = ":memory:";

import { beforeEach, describe, expect, test } from "bun:test";
import { z } from "zod";

const { default: db, requireRow } = await import("../db");
const { BuildRun, activeBuildRuns } = await import("../build-runs");
const { startCron } = await import("../cron");
const { handleRuns } = await import("./runs");

async function call(method: string, path: string): Promise<Response> {
  const req = new Request(`http://localhost${path}`, { method });
  const res = await handleRuns(req, new URL(req.url));
  if (!res) throw new Error(`handleRuns returned null for ${method} ${path}`);
  return res;
}

function runsOf<T extends z.ZodType>(row: T) {
  return z.object({ runs: z.array(row) });
}

function makeProject(name: string): number {
  return requireRow(
    db
      .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
        "INSERT INTO projects (name) VALUES (?) RETURNING id",
      )
      .get(name),
  ).id;
}

function makeCron(projectId: number, name: string): number {
  return requireRow(
    db
      .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
        "INSERT INTO crons (project_id, name, schedule, command) VALUES (?, ?, '* * * * *', 'echo hi') RETURNING id",
      )
      .get(projectId, name),
  ).id;
}

function makeRun(
  projectId: number,
  opts: { cronId?: number | null; stdout?: string; stderr?: string; exitCode?: number | null } = {},
): number {
  return requireRow(
    db
      .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
        `INSERT INTO runs (project_id, cron_id, started_at, finished_at, exit_code, stdout, stderr, duration_ms)
         VALUES (?, ?, datetime('now'), datetime('now'), ?, ?, ?, ?)
         RETURNING id`,
      )
      .get(
        projectId,
        opts.cronId ?? null,
        opts.exitCode ?? 0,
        opts.stdout ?? "",
        opts.stderr ?? "",
        100,
      ),
  ).id;
}

describe("#37 GET /api/projects/:id/runs include_output flag", () => {
  beforeEach(() => {
    db.query("DELETE FROM runs").run();
    db.query("DELETE FROM crons").run();
    db.query("DELETE FROM projects").run();
  });

  test("default (no flag) returns full stdout/stderr — preserves UI contract", async () => {
    const pid = makeProject("a");
    makeRun(pid, { stdout: "hello world", stderr: "" });
    const res = await call("GET", `/api/projects/${pid}/runs`);
    const body = runsOf(z.object({ stdout: z.string() }))
      .extend({ total: z.number() })
      .parse(await res.json());
    expect(body.runs).toHaveLength(1);
    const [row] = body.runs;
    expect(row?.stdout).toBe("hello world");
  });

  test("include_output=true behaves like the default", async () => {
    const pid = makeProject("a");
    makeRun(pid, { stdout: "abc" });
    const res = await call("GET", `/api/projects/${pid}/runs?include_output=true`);
    const body = runsOf(z.object({ stdout: z.string() })).parse(await res.json());
    const [row] = body.runs;
    expect(row?.stdout).toBe("abc");
  });

  test("include_output=false strips stdout/stderr and returns *_bytes counts", async () => {
    const pid = makeProject("a");
    const bigStdout = "x".repeat(50_000);
    const bigStderr = "y".repeat(1_000);
    makeRun(pid, { stdout: bigStdout, stderr: bigStderr });
    const res = await call("GET", `/api/projects/${pid}/runs?include_output=false`);
    const body = runsOf(z.record(z.string(), z.unknown()))
      .extend({ total: z.number() })
      .parse(await res.json());
    expect(body.runs).toHaveLength(1);
    const [row] = body.runs;
    if (!row) throw new Error("expected one run row");
    expect(row.stdout).toBeUndefined();
    expect(row.stderr).toBeUndefined();
    expect(row.stdout_bytes).toBe(50_000);
    expect(row.stderr_bytes).toBe(1_000);
    expect(row.status).toBe("success");
    expect(row.id).toBeDefined();
    expect(row.exit_code).toBe(0);
    expect(row.started_at).toBeDefined();
    expect(row.finished_at).toBeDefined();
  });

  test("multibyte stdout reports UTF-8 byte count, not char count", async () => {
    const pid = makeProject("a");
    makeRun(pid, { stdout: "é🙂" });
    const res = await call("GET", `/api/projects/${pid}/runs?include_output=false`);
    const body = runsOf(z.object({ stdout_bytes: z.number() })).parse(await res.json());
    const [row] = body.runs;
    expect(row?.stdout_bytes).toBe(6);
  });

  test("running run with NULL stdout/stderr reports 0 bytes, not null", async () => {
    const pid = makeProject("a");
    db.query(
      `INSERT INTO runs (project_id, cron_id, started_at, exit_code, stdout, stderr, duration_ms)
       VALUES (?, NULL, datetime('now'), NULL, NULL, NULL, NULL)`,
    ).run(pid);
    const res = await call("GET", `/api/projects/${pid}/runs?include_output=false`);
    const body = runsOf(
      z.object({ stdout_bytes: z.number(), stderr_bytes: z.number(), status: z.string() }),
    ).parse(await res.json());
    const [row] = body.runs;
    expect(row?.stdout_bytes).toBe(0);
    expect(row?.stderr_bytes).toBe(0);
    expect(row?.status).toBe("running");
  });

  test("list joins cron name/command for cron runs", async () => {
    const pid = makeProject("a");
    const cid = makeCron(pid, "nightly");
    makeRun(pid, { cronId: cid });
    const res = await call("GET", `/api/projects/${pid}/runs?include_output=false`);
    const body = runsOf(z.object({ cron_name: z.string(), cron_command: z.string() })).parse(
      await res.json(),
    );
    const [row] = body.runs;
    expect(row?.cron_name).toBe("nightly");
    expect(row?.cron_command).toBe("echo hi");
  });

  test("deleted cron leaves cron_id NULL on its old runs (SET NULL semantics)", async () => {
    const pid = makeProject("a");
    const cid = makeCron(pid, "soon-deleted");
    makeRun(pid, { cronId: cid });
    db.query("DELETE FROM crons WHERE id = ?").run(cid);
    const res = await call("GET", `/api/projects/${pid}/runs?include_output=false`);
    const body = runsOf(
      z.object({ cron_id: z.number().nullable(), cron_name: z.string().nullable() }),
    ).parse(await res.json());
    const [row] = body.runs;
    expect(row?.cron_id).toBeNull();
    expect(row?.cron_name).toBeNull();
  });

  test("detail route /api/runs/:id always returns full payload regardless of list flag", async () => {
    const pid = makeProject("a");
    const rid = makeRun(pid, { stdout: "full output here" });
    const res = await call("GET", `/api/runs/${rid}`);
    const body = z.object({ stdout: z.string(), status: z.string() }).parse(await res.json());
    expect(body.stdout).toBe("full output here");
    expect(body.status).toBe("success");
  });
});

describe("#65 list orders by started_at_ms with id tie-breaker", () => {
  beforeEach(() => {
    db.query("DELETE FROM runs").run();
    db.query("DELETE FROM projects").run();
  });

  test("two builds in the same wall-clock second sort by started_at_ms DESC", async () => {
    const pid = makeProject("a");
    const earlier = requireRow(
      db
        .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
          `INSERT INTO runs (project_id, cron_id, started_at, started_at_ms, finished_at, exit_code, stdout)
         VALUES (?, NULL, datetime('now'), 1000, datetime('now'), 0, '')
         RETURNING id`,
        )
        .get(pid),
    );
    const later = requireRow(
      db
        .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
          `INSERT INTO runs (project_id, cron_id, started_at, started_at_ms, finished_at, exit_code, stdout)
         VALUES (?, NULL, datetime('now'), 2000, datetime('now'), 0, '')
         RETURNING id`,
        )
        .get(pid),
    );

    const res = await call("GET", `/api/projects/${pid}/runs?include_output=false`);
    const body = runsOf(z.object({ id: z.number() })).parse(await res.json());
    expect(body.runs.map((r) => r.id)).toEqual([later.id, earlier.id]);
  });

  test("identical started_at_ms falls back to id DESC", async () => {
    const pid = makeProject("a");
    const first = requireRow(
      db
        .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
          `INSERT INTO runs (project_id, cron_id, started_at, started_at_ms, finished_at, exit_code, stdout)
         VALUES (?, NULL, datetime('now'), 5000, datetime('now'), 0, '')
         RETURNING id`,
        )
        .get(pid),
    );
    const second = requireRow(
      db
        .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
          `INSERT INTO runs (project_id, cron_id, started_at, started_at_ms, finished_at, exit_code, stdout)
         VALUES (?, NULL, datetime('now'), 5000, datetime('now'), 0, '')
         RETURNING id`,
        )
        .get(pid),
    );

    const res = await call("GET", `/api/projects/${pid}/runs?include_output=false`);
    const body = runsOf(z.object({ id: z.number() })).parse(await res.json());
    expect(body.runs.map((r) => r.id)).toEqual([second.id, first.id]);
  });
});

describe("#68 POST /api/runs/:id/stop dispatch", () => {
  beforeEach(() => {
    db.query("DELETE FROM runs").run();
    db.query("DELETE FROM projects").run();

    activeBuildRuns.clear();
  });

  test("active build run → 200 { ok:true, result:'cancelled' } and row finalized exit=130", async () => {
    const pid = makeProject("a");
    const run = new BuildRun(pid);

    const res = await call("POST", `/api/runs/${run.id}/stop`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, result: "cancelled" });
    expect(run.abort.signal.aborted).toBe(true);

    const row = requireRow(
      db
        .query<
          {
            exit_code: number;
            stderr: string;
          },
          import("bun:sqlite").SQLQueryBindings[]
        >("SELECT exit_code, stderr FROM runs WHERE id = ?")
        .get(run.id),
    );
    expect(row.exit_code).toBe(130);
    expect(row.stderr).toContain("[cancelled by user]");
  });

  test("active build past markStreamingDone → 409 { ok:false, result:'not_cancellable' }", async () => {
    const pid = makeProject("a");
    const run = new BuildRun(pid);
    run.markStreamingDone();

    const res = await call("POST", `/api/runs/${run.id}/stop`);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ ok: false, result: "not_cancellable" });

    const row = requireRow(
      db
        .query<
          {
            finished_at: string | null;
          },
          import("bun:sqlite").SQLQueryBindings[]
        >("SELECT finished_at FROM runs WHERE id = ?")
        .get(run.id),
    );
    expect(row.finished_at).toBeNull();
    run.finalize(0);
  });

  test("finished row → 409 { ok:false, result:'already_finished' }", async () => {
    const pid = makeProject("a");
    const rid = requireRow(
      db
        .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
          `INSERT INTO runs (project_id, cron_id, started_at, finished_at, exit_code, stdout)
           VALUES (?, NULL, datetime('now'), datetime('now'), 0, '') RETURNING id`,
        )
        .get(pid),
    ).id;

    const res = await call("POST", `/api/runs/${rid}/stop`);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ ok: false, result: "already_finished" });
  });

  test("missing row → 404 { ok:false, result:'not_found' }", async () => {
    const res = await call("POST", `/api/runs/999999/stop`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ ok: false, result: "not_found" });
  });

  test("unfinished row not in active registry → 409 { ok:false, result:'not_active' }", async () => {
    const pid = makeProject("a");
    const rid = requireRow(
      db
        .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
          `INSERT INTO runs (project_id, cron_id, started_at)
           VALUES (?, NULL, datetime('now')) RETURNING id`,
        )
        .get(pid),
    ).id;

    const res = await call("POST", `/api/runs/${rid}/stop`);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ ok: false, result: "not_active" });
  });

  test("cron without an exec ID reports uncertain cancellation", async () => {
    const { activeRuns } = await import("../cron");
    const pid = makeProject("a");
    const cron = requireRow(
      db
        .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
          `INSERT INTO crons (project_id, name, schedule, command)
         VALUES (?, 'nightly', '* * * * *', 'echo') RETURNING id`,
        )
        .get(pid),
    );
    const rid = requireRow(
      db
        .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
          `INSERT INTO runs (project_id, cron_id, started_at)
           VALUES (?, ?, datetime('now')) RETURNING id`,
        )
        .get(pid, cron.id),
    ).id;

    const controller = new AbortController();
    activeRuns.set(rid, { controller, execId: "", finalize: () => {} });

    const res = await call("POST", `/api/runs/${rid}/stop`);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      ok: false,
      result: "cron_kill_incomplete",
      live_remaining: 0,
    });
    expect(controller.signal.aborted).toBe(true);
    activeRuns.delete(rid);
  });
});

test("deploy and cron runs report their times in the same format", async () => {
  const projectId = makeProject("times");
  db.query(
    "INSERT INTO runs (project_id, started_at, finished_at) VALUES (?, '2026-12-22 11:16:49', NULL), (?, '2026-12-22T11:18:38.862Z', '2026-12-22 11:18:39')",
  ).run(projectId, projectId);

  const { runs } = runsOf(
    z.object({ started_at: z.string(), finished_at: z.string().nullable() }),
  ).parse(await (await call("GET", `/api/projects/${projectId}/runs`)).json());

  expect(runs.map((run) => [run.started_at, run.finished_at])).toEqual([
    ["2026-12-22T11:18:38.862Z", "2026-12-22T11:18:39Z"],
    ["2026-12-22T11:16:49Z", null],
  ]);
});

test("a deleted cron's runs are not reported as deployments", async () => {
  const projectId = makeProject("deleted-cron");
  const deploy = new BuildRun(projectId);
  deploy.finalize(0);
  const cronId = makeCron(projectId, "nightly");
  const cron = {
    id: cronId,
    project_id: projectId,
    name: "nightly",
    schedule: "* * * * *",
    command: "echo hi",
    timeout_ms: 1000,
    enabled: 1,
  };
  const cronRun = startCron(cron, "container", async () => ({
    exitCode: 0,
    stdout: "hi",
    stderr: "",
  }));
  await cronRun.completion;
  db.query("DELETE FROM crons WHERE id = ?").run(cronId);

  const Row = z.object({ id: z.number(), kind: z.string(), started_at: z.string() });
  for (const query of ["", "?include_output=false"]) {
    const res = await call("GET", `/api/projects/${projectId}/runs${query}`);
    const { runs } = runsOf(Row).parse(await res.json());
    expect(runs.map((run) => [run.id, run.kind])).toEqual([
      [cronRun.runId, "cron"],
      [deploy.id, "deploy"],
    ]);
  }

  const detail = Row.parse(await (await call("GET", `/api/runs/${cronRun.runId}`)).json());
  expect(detail.kind).toBe("cron");

  const build = Row.parse(
    await (await call("GET", `/api/projects/${projectId}/build-output`)).json(),
  );
  expect(build.id).toBe(deploy.id);
  expect(build.started_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
});
