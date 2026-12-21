process.env.MOOR_DB_PATH = ":memory:";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { z } from "zod";

const { default: db, requireRow } = await import("./db");
const { disableDrain, enableDrain } = await import("./drain");
const { handleDocker } = await import("./routes/docker");
const { handleExec: handleExecRoute } = await import("./routes/exec");
const { handleCrons } = await import("./routes/crons");
const { handleServer } = await import("./routes/server");
const { upgradeTerminal } = await import("./terminal");

async function call(
  handler: (req: Request, url: URL) => Promise<Response | null>,
  method: string,
  path: string,
  body?: unknown,
): Promise<Response> {
  const req = new Request(`http://localhost${path}`, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const res = await handler(req, new URL(req.url));
  if (!res) throw new Error(`handler returned null for ${method} ${path}`);
  return res;
}

function insertProject(name: string): { id: number } {
  return requireRow(
    db
      .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
        "INSERT INTO projects (name, docker_image, branch, dockerfile, restart_policy, status, container_id) VALUES (?, 'alpine:latest', 'main', 'Dockerfile', 'unless-stopped', 'running', 'fake-container-id') RETURNING id",
      )
      .get(name),
  );
}

function insertCron(projectId: number): { id: number } {
  return requireRow(
    db
      .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
        "INSERT INTO crons (project_id, name, schedule, command) VALUES (?, 'c', '* * * * *', 'echo') RETURNING id",
      )
      .get(projectId),
  );
}

const DrainRefusalBody = z.object({
  error: z.string(),
  reason: z.string().nullable(),
  expires_at: z.string().nullable(),
  hint: z.string(),
});

async function expectDrain503(res: Response): Promise<void> {
  expect(res.status).toBe(503);
  const body = DrainRefusalBody.parse(await res.json());
  expect(body.error).toBe("moor is draining");
  expect(body.reason).toBe("upgrading");
  expect(body.expires_at).not.toBeNull();
  expect(body.hint).toContain("moor_drain_disable");
}

describe("#79 drain gates on action routes", () => {
  beforeEach(() => {
    db.query("DELETE FROM crons").run();
    db.query("DELETE FROM projects").run();
    db.query("DELETE FROM drain_state").run();
  });

  afterEach(() => {
    disableDrain();
  });

  test("POST /api/projects/:id/run returns 503 when drained", async () => {
    const p = insertProject("p");
    enableDrain({ reason: "upgrading", ttl_minutes: 30 });
    const res = await call(handleDocker, "POST", `/api/projects/${p.id}/run`);
    await expectDrain503(res);
  });

  test("POST /api/projects/:id/build returns 503 when drained", async () => {
    const p = insertProject("p");
    enableDrain({ reason: "upgrading", ttl_minutes: 30 });
    const res = await call(handleDocker, "POST", `/api/projects/${p.id}/build`);
    await expectDrain503(res);
  });

  test("POST /api/projects/:id/start returns 503 when drained", async () => {
    const p = insertProject("p");
    enableDrain({ reason: "upgrading", ttl_minutes: 30 });
    const res = await call(handleDocker, "POST", `/api/projects/${p.id}/start`);
    await expectDrain503(res);
  });

  test("POST /api/projects/:id/restart returns 503 before stopping when drained", async () => {
    const p = insertProject("p");
    enableDrain({ reason: "upgrading", ttl_minutes: 30 });
    const res = await call(handleDocker, "POST", `/api/projects/${p.id}/restart`);
    await expectDrain503(res);

    const project = requireRow(
      db
        .query<
          {
            status: string;
          },
          import("bun:sqlite").SQLQueryBindings[]
        >("SELECT status FROM projects WHERE id = ?")
        .get(p.id),
    );
    expect(project.status).toBe("running");
  });

  test("POST /api/projects/:id/exec returns 503 when drained (sync exec)", async () => {
    const p = insertProject("p");
    enableDrain({ reason: "upgrading", ttl_minutes: 30 });
    const res = await call(handleDocker, "POST", `/api/projects/${p.id}/exec`, {
      command: "echo hi",
    });
    await expectDrain503(res);
  });

  test("POST /api/projects/:id/exec/async returns 503 when drained", async () => {
    const p = insertProject("p");
    enableDrain({ reason: "upgrading", ttl_minutes: 30 });
    const res = await call(handleExecRoute, "POST", `/api/projects/${p.id}/exec/async`, {
      command: "echo hi",
    });
    await expectDrain503(res);
  });

  test("POST /api/crons/:id/run returns 503 when drained", async () => {
    const p = insertProject("p");
    const c = insertCron(p.id);
    enableDrain({ reason: "upgrading", ttl_minutes: 30 });
    const res = await call(handleCrons, "POST", `/api/crons/${c.id}/run`);
    await expectDrain503(res);
  });

  test("POST /api/projects/:id/stop is NOT gated by drain (stop is fine during drain)", async () => {
    const p = insertProject("p");
    enableDrain({ reason: "upgrading", ttl_minutes: 30 });

    const res = await call(handleDocker, "POST", `/api/projects/${p.id}/stop`);
    expect(res.status).not.toBe(503);
  });

  test("GET /api/projects/:id/logs is NOT gated by drain (logs are read-only)", async () => {
    const p = insertProject("p");
    enableDrain({ reason: "upgrading", ttl_minutes: 30 });
    const res = await call(handleDocker, "GET", `/api/projects/${p.id}/logs`);
    expect(res.status).not.toBe(503);
  });

  test("upgradeTerminal returns 503 when drained, WITHOUT calling server.upgrade", async () => {
    const p = insertProject("p");
    enableDrain({ reason: "upgrading", ttl_minutes: 30 });
    let upgradeCalled = false;
    const fakeServer = {
      upgrade: () => {
        upgradeCalled = true;
        return true;
      },
    };
    const req = new Request(`http://localhost/api/projects/${p.id}/terminal`);
    const res = await upgradeTerminal(req, fakeServer);
    expect(upgradeCalled).toBe(false);
    expect(res).not.toBe(true);
    if (res === true) throw new Error("unreachable");
    expect(res.status).toBe(503);
    const body = z.object({ error: z.string(), hint: z.string() }).parse(await res.json());
    expect(body.error).toBe("moor is draining");
    expect(body.hint).toContain("moor_drain_disable");
  });
});

describe("#79 drain server routes (GET /api/server/drain)", () => {
  beforeEach(() => {
    db.query("DELETE FROM drain_state").run();
    db.query("DELETE FROM runs").run();
    db.query("DELETE FROM exec_runs").run();
    db.query("DELETE FROM crons").run();
    db.query("DELETE FROM projects").run();
  });

  afterEach(() => {
    disableDrain();
  });

  test("status returns disabled state + zero counts when drain is off", async () => {
    const res = await call(handleServer, "GET", "/api/server/drain");
    expect(res.status).toBe(200);
    const body = z
      .object({
        state: z.object({ enabled: z.boolean() }),
        active_work: z.object({ builds_in_flight: z.number() }),
      })
      .parse(await res.json());
    expect(body.state.enabled).toBe(false);
    expect(body.active_work.builds_in_flight).toBe(0);
  });

  test("enable writes the row and returns it", async () => {
    const res = await call(handleServer, "POST", "/api/server/drain/enable", {
      reason: "test",
      ttl_minutes: 30,
    });
    expect(res.status).toBe(200);
    const body = z
      .object({
        state: z.object({ enabled: z.boolean(), reason: z.string(), expires_at: z.string() }),
      })
      .parse(await res.json());
    expect(body.state.enabled).toBe(true);
    expect(body.state.reason).toBe("test");
    expect(body.state.expires_at).not.toBeNull();
  });

  test("disable clears the row", async () => {
    enableDrain({ reason: "test", ttl_minutes: 30 });
    const res = await call(handleServer, "POST", "/api/server/drain/disable", {});
    expect(res.status).toBe(200);
    const body = z.object({ state: z.object({ enabled: z.boolean() }) }).parse(await res.json());
    expect(body.state.enabled).toBe(false);
  });

  test("enable with no body uses defaults (default TTL, no reason)", async () => {
    const req = new Request("http://localhost/api/server/drain/enable", { method: "POST" });
    const res = await handleServer(req, new URL(req.url));
    expect(res).not.toBeNull();
    if (!res) throw new Error("expected drain response");
    expect(res.status).toBe(200);
    const body = z
      .object({
        state: z.object({
          enabled: z.boolean(),
          reason: z.string().nullable(),
          expires_at: z.string(),
        }),
      })
      .parse(await res.json());
    expect(body.state.enabled).toBe(true);
    expect(body.state.reason).toBeNull();
    expect(body.state.expires_at).not.toBeNull();
  });
});
