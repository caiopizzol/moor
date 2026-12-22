process.env.MOOR_DB_PATH = ":memory:";

import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import { z } from "zod";

const { default: db, requireRow } = await import("../db");
const { handleDocker } = await import("./docker");

async function call(method: string, path: string, body?: unknown): Promise<Response> {
  const req = new Request(`http://localhost${path}`, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const res = await handleDocker(req, new URL(req.url));
  if (!res) throw new Error(`handleDocker returned null for ${method} ${path}`);
  return res;
}

async function errorMessage(res: Response): Promise<string> {
  return z.object({ error: z.string() }).parse(await res.json()).error;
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

test("a queued nonblocking rebuild can be cancelled before it starts Docker", async () => {
  const { acquireProjectLifecycleLock } = await import("../deploy");
  const { activeBuildRuns } = await import("../build-runs");
  const { handleRuns } = await import("./runs");
  const project = insertProject("queued-rebuild");
  db.query("UPDATE projects SET docker_image = NULL, github_url = ? WHERE id = ?").run(
    "https://github.com/acme/demo",
    project.id,
  );
  const release = await acquireProjectLifecycleLock(project.id);
  try {
    const response = await call("POST", `/api/projects/${project.id}/run?wait=false`);
    expect(response.status).toBe(202);
    const { run_id } = z
      .object({
        run_id: z.number(),
        project_id: z.literal(project.id),
        status: z.literal("running"),
      })
      .parse(await response.json());
    expect(activeBuildRuns.has(run_id)).toBe(true);
    const build = await call("POST", `/api/projects/${project.id}/build`);
    expect(build.status).toBe(409);
    expect(await build.json()).toMatchObject({
      code: "deployment_in_progress",
      project_id: project.id,
    });
    expect(db.query("SELECT id FROM runs WHERE project_id = ?").all(project.id)).toEqual([
      { id: run_id },
    ]);
    const stop = new Request(`http://localhost/api/runs/${run_id}/stop`, { method: "POST" });
    const stopped = await handleRuns(stop, new URL(stop.url));
    expect(await stopped?.json()).toMatchObject({ ok: true, result: "cancelled" });
    expect(activeBuildRuns.has(run_id)).toBe(false);
    expect(db.query("SELECT exit_code FROM runs WHERE id = ?").get(run_id)).toEqual({
      exit_code: 130,
    });
  } finally {
    release();
  }
  const after = await acquireProjectLifecycleLock(project.id);
  after();
  expect(db.query("SELECT status FROM projects WHERE id = ?").get(project.id)).toEqual({
    status: "running",
  });
});

describe("#34 POST /exec timeout_ms validation", () => {
  beforeEach(() => {
    db.query("DELETE FROM projects").run();
  });

  test("rejects timeout_ms below the minimum", async () => {
    const p = insertProject("a");
    const res = await call("POST", `/api/projects/${p.id}/exec`, {
      command: "echo hi",
      timeout_ms: 500,
    });
    expect(res.status).toBe(400);
    expect(await errorMessage(res)).toContain("timeout_ms must be an integer between");
  });

  test("rejects timeout_ms above the maximum", async () => {
    const p = insertProject("b");
    const res = await call("POST", `/api/projects/${p.id}/exec`, {
      command: "echo hi",
      timeout_ms: 3_600_001,
    });
    expect(res.status).toBe(400);
    expect(await errorMessage(res)).toContain("timeout_ms must be an integer between");
  });

  test("rejects non-integer timeout_ms", async () => {
    const p = insertProject("c");
    const res = await call("POST", `/api/projects/${p.id}/exec`, {
      command: "echo hi",
      timeout_ms: 5000.5,
    });
    expect(res.status).toBe(400);
    expect(await errorMessage(res)).toContain("timeout_ms must be an integer between");
  });

  test("rejects negative timeout_ms", async () => {
    const p = insertProject("d");
    const res = await call("POST", `/api/projects/${p.id}/exec`, {
      command: "echo hi",
      timeout_ms: -1,
    });
    expect(res.status).toBe(400);
    expect(await errorMessage(res)).toContain("timeout_ms must be an integer between");
  });

  test("accepts a valid timeout_ms and reaches the Docker layer", async () => {
    const p = insertProject("e");
    const res = await call("POST", `/api/projects/${p.id}/exec`, {
      command: "echo hi",
      timeout_ms: 30_000,
    });
    expect(res.status).not.toBe(400);
  });

  test("accepts missing timeout_ms and uses the default", async () => {
    const p = insertProject("f");
    const res = await call("POST", `/api/projects/${p.id}/exec`, {
      command: "echo hi",
    });
    expect(res.status).not.toBe(400);
  });

  test("rejects requests with no command (existing behavior preserved)", async () => {
    const p = insertProject("g");
    const res = await call("POST", `/api/projects/${p.id}/exec`, { timeout_ms: 30_000 });
    expect(res.status).toBe(400);
    expect(await errorMessage(res)).toBe("Missing command");
  });

  test("rejects a body that is not a JSON object before any Docker call", async () => {
    const p = insertProject("h");
    const fetchSpy = spyOn(globalThis, "fetch").mockRejectedValue(
      new Error("unexpected Docker call"),
    );
    try {
      const res = await call("POST", `/api/projects/${p.id}/exec`, null);
      expect(res.status).toBe(400);
      expect(await errorMessage(res)).toBe("request body must be a JSON object");
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test("rejects a non-string command before any Docker call", async () => {
    const p = insertProject("i");
    const fetchSpy = spyOn(globalThis, "fetch").mockRejectedValue(
      new Error("unexpected Docker call"),
    );
    try {
      const res = await call("POST", `/api/projects/${p.id}/exec`, { command: ["ls"] });
      expect(res.status).toBe(400);
      expect(await errorMessage(res)).toBe("command must be a string");
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test("rejects a string timeout_ms before any Docker call", async () => {
    const p = insertProject("j");
    const fetchSpy = spyOn(globalThis, "fetch").mockRejectedValue(
      new Error("unexpected Docker call"),
    );
    try {
      const res = await call("POST", `/api/projects/${p.id}/exec`, {
        command: "ls",
        timeout_ms: "5",
      });
      expect(res.status).toBe(400);
      expect(await errorMessage(res)).toContain("timeout_ms must be an integer between");
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test("returns 400 when the project's container is not running, regardless of timeout_ms", async () => {
    db.query(
      "INSERT INTO projects (name, docker_image, branch, dockerfile, restart_policy, status) VALUES ('stopped-p', 'alpine:latest', 'main', 'Dockerfile', 'unless-stopped', 'stopped')",
    ).run();
    const row = requireRow(
      db
        .query<
          {
            id: number;
          },
          import("bun:sqlite").SQLQueryBindings[]
        >("SELECT id FROM projects WHERE name = 'stopped-p'")
        .get(),
    );
    const res = await call("POST", `/api/projects/${row.id}/exec`, {
      command: "echo hi",
      timeout_ms: 30_000,
    });

    expect(res.status).toBe(400);
    expect(await errorMessage(res)).toBe("Project has no container; build/start it first");
  });
});

const { getContainerLogs, parseDockerLogsBody } = await import("../docker");
const { buildLogsResponse, buildErrorEvents, buildErrorResponse } = await import("./docker");

function dockerFrame(text: string): Uint8Array {
  const bytes = new TextEncoder().encode(text);

  const buf = new ArrayBuffer(8 + bytes.length);
  const frame = new Uint8Array(buf);
  frame[0] = 1;
  frame[4] = (bytes.length >>> 24) & 0xff;
  frame[5] = (bytes.length >>> 16) & 0xff;
  frame[6] = (bytes.length >>> 8) & 0xff;
  frame[7] = bytes.length & 0xff;
  frame.set(bytes, 8);
  return frame;
}

describe("#74 parseDockerLogsBody (pure)", () => {
  test("strips 8-byte frame headers and the Docker timestamp prefix", () => {
    const body = dockerFrame("2026-05-24T10:00:00.000000000Z hello world\n");
    const parsed = parseDockerLogsBody(body, 0);
    expect(parsed.logs).toBe("hello world\n");
    expect(parsed.lastTimestamp).toBe(Math.ceil(new Date("2026-05-24T10:00:00Z").getTime() / 1000));
  });

  test("lines without a timestamp are passed through unchanged", () => {
    const body = dockerFrame("no timestamp\n");
    const parsed = parseDockerLogsBody(body, 42);
    expect(parsed.logs).toBe("no timestamp\n");
    expect(parsed.lastTimestamp).toBe(42);
  });
});

describe("#74 getContainerLogs union — each branch via injected fetcher", () => {
  test("ok branch returns { ok: true, logs, lastTimestamp }", async () => {
    const fetcher = async () => {
      const frame = dockerFrame("2026-05-24T10:00:00.000000000Z line\n");

      return new Response(Buffer.from(frame), { status: 200 });
    };
    const result = await getContainerLogs("any", {}, fetcher);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.logs).toBe("line\n");
      expect(result.lastTimestamp).toBeGreaterThan(0);
    }
  });

  test("404 from Docker → { ok: false, kind: 'missing' }", async () => {
    const fetcher = async () => new Response("no such container", { status: 404 });
    const result = await getContainerLogs("any", {}, fetcher);
    expect(result).toEqual({ ok: false, kind: "missing" });
  });

  test("500 from Docker → { ok: false, kind: 'error', message }", async () => {
    const fetcher = async () => new Response("daemon busted", { status: 500 });
    const result = await getContainerLogs("any", {}, fetcher);
    expect(result.ok).toBe(false);
    if (!result.ok && result.kind === "error") {
      expect(result.message).toContain("500");
      expect(result.message).toContain("daemon busted");
    }
  });

  test("fetcher throws (socket unreachable) → { ok: false, kind: 'error', message }", async () => {
    const fetcher = async () => {
      throw new Error("ECONNREFUSED");
    };
    const result = await getContainerLogs("any", {}, fetcher);
    expect(result).toEqual({ ok: false, kind: "error", message: "ECONNREFUSED" });
  });
});

describe("#74 buildLogsResponse — each state branch", () => {
  test("ok + live_status='running' → state='ok', 200", () => {
    const r = buildLogsResponse({ ok: true, logs: "hi", lastTimestamp: 5 }, "running");
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ logs: "hi", lastTimestamp: 5, state: "ok" });
  });

  test("ok + live_status='stopped' → state='exited' (logs from a dead container)", () => {
    const r = buildLogsResponse({ ok: true, logs: "last words", lastTimestamp: 7 }, "stopped");
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ logs: "last words", lastTimestamp: 7, state: "exited" });
  });

  test("ok + live_status='error' → state='exited' (non-running counts as exited)", () => {
    const r = buildLogsResponse({ ok: true, logs: "x", lastTimestamp: 0 }, "error");
    expect(r.body.state).toBe("exited");
  });

  test("ok + live_status='restarting' → state='restarting'", () => {
    const r = buildLogsResponse({ ok: true, logs: "x", lastTimestamp: 0 }, "restarting");
    expect(r.body.state).toBe("restarting");
  });

  test("ok + live_status=null (reconciler hasn't ticked) → state='ok'", () => {
    const r = buildLogsResponse({ ok: true, logs: "x", lastTimestamp: 0 }, null);
    expect(r.body.state).toBe("ok");
  });

  test("missing → state='missing', 200, empty logs", () => {
    const r = buildLogsResponse({ ok: false, kind: "missing" }, "running");
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ logs: "", lastTimestamp: 0, state: "missing" });
  });

  test("docker_error → state='docker_error', 502, error message preserved", () => {
    const r = buildLogsResponse({ ok: false, kind: "error", message: "ECONNREFUSED" }, "running");
    expect(r.status).toBe(502);
    expect(r.body).toEqual({
      logs: "",
      lastTimestamp: 0,
      state: "docker_error",
      error: "ECONNREFUSED",
    });
  });
});

describe("#74 GET /api/projects/:id/logs — end-to-end no_container path", () => {
  beforeEach(() => {
    db.query("DELETE FROM projects").run();
  });

  test("no container_id → state='no_container', empty logs, 200 (no Docker call)", async () => {
    const p = requireRow(
      db
        .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
          "INSERT INTO projects (name, status) VALUES ('a', 'stopped') RETURNING id",
        )
        .get(),
    );
    const res = await call("GET", `/api/projects/${p.id}/logs`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ logs: "", lastTimestamp: 0, state: "no_container" });
  });
});

describe("#112 build path credential resolution", () => {
  beforeEach(() => {
    db.query("DELETE FROM projects").run();
    db.query("DELETE FROM source_credentials").run();
  });

  function makeCred(
    hostname: string,
    label: string,
    state: "active" | "failed" = "active",
  ): number {
    const row = requireRow(
      db
        .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
          "INSERT INTO source_credentials (hostname, label, username, secret, state) VALUES (?, ?, 'x-access-token', 'ghp_a', ?) RETURNING id",
        )
        .get(hostname, label, state),
    );
    return row.id;
  }

  function makeGithubProject(
    name: string,
    source_credential_id: number | null = null,
    githubUrl = "https://github.com/owner/repo",
  ): number {
    const row = requireRow(
      db
        .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
          "INSERT INTO projects (name, github_url, branch, dockerfile, restart_policy, status, source_credential_id) VALUES (?, ?, 'main', 'Dockerfile', 'unless-stopped', 'stopped', ?) RETURNING id",
        )
        .get(name, githubUrl, source_credential_id),
    );
    return row.id;
  }

  function statusOf(id: number): string {
    const row = requireRow(
      db
        .query<
          {
            status: string;
          },
          import("bun:sqlite").SQLQueryBindings[]
        >("SELECT status FROM projects WHERE id = ?")
        .get(id),
    );
    return row.status;
  }

  test("host mismatch returns 400 BEFORE flipping status to building", async () => {
    const wrongHost = makeCred("gitlab.com", "wrong-host");
    const pId = makeGithubProject("p1", wrongHost);
    const res = await call("POST", `/api/projects/${pId}/build`);
    expect(res.status).toBe(400);
    const body = z.object({ code: z.string() }).parse(await res.json());
    expect(body.code).toBe("credential_host_mismatch");

    expect(statusOf(pId)).toBe("stopped");
    const runCount = requireRow(
      db
        .query<
          {
            n: number;
          },
          import("bun:sqlite").SQLQueryBindings[]
        >("SELECT COUNT(*) as n FROM runs WHERE project_id = ?")
        .get(pId),
    );
    expect(runCount.n).toBe(0);
  });

  test("failed credential returns 400 with credential_not_active (build strict)", async () => {
    const dead = makeCred("github.com", "dead", "failed");
    const pId = makeGithubProject("p2", dead);
    const res = await call("POST", `/api/projects/${pId}/build`);
    expect(res.status).toBe(400);
    const body = z.object({ code: z.string(), state: z.string() }).parse(await res.json());
    expect(body.code).toBe("credential_not_active");
    expect(body.state).toBe("failed");
    expect(statusOf(pId)).toBe("stopped");
  });

  test("/run resolves host_mismatch before opening the SSE stream", async () => {
    const wrongHost = makeCred("gitlab.com", "wrong");
    const pId = makeGithubProject("p-run-host", wrongHost);
    const res = await call("POST", `/api/projects/${pId}/run`);
    expect(res.status).toBe(400);
    const body = z.object({ code: z.string() }).parse(await res.json());
    expect(body.code).toBe("credential_host_mismatch");
    expect(statusOf(pId)).toBe("stopped");
  });

  test("github.com and www.github.com URLs pass route URL validation", async () => {
    const wrongHost = makeCred("gitlab.com", "validation-wrong-host");
    const cases = [
      ["github", "https://github.com/owner/repo", "github.com"],
      ["www-github", "https://www.github.com/owner/repo", "www.github.com"],
    ] as const;

    for (const [name, githubUrl, requestHostname] of cases) {
      const pId = makeGithubProject(`p-${name}`, wrongHost, githubUrl);
      const res = await call("POST", `/api/projects/${pId}/build`);
      expect(res.status).toBe(400);
      const body = z
        .object({ code: z.string(), request_hostname: z.string() })
        .parse(await res.json());
      expect(body.code).toBe("credential_host_mismatch");
      expect(body.request_hostname).toBe(requestHostname);
      expect(statusOf(pId)).toBe("stopped");
    }
  });

  test("lookalike hosts, insecure protocol, and GitHub subdomains are rejected", async () => {
    const cases = [
      ["evil", "https://evilgithub.com/owner/repo"],
      ["http", "http://github.com/owner/repo"],
      ["gist", "https://gist.github.com/x"],
    ] as const;

    for (const [name, githubUrl] of cases) {
      const pId = makeGithubProject(`p-${name}`, null, githubUrl);
      const res = await call("POST", `/api/projects/${pId}/build`);
      expect(res.status).toBe(400);
      expect(await errorMessage(res)).toBe("Only GitHub URLs are supported");
      expect(statusOf(pId)).toBe("stopped");
    }
  });

  test("build and start action validation errors use the JSON error envelope", async () => {
    const noGithubId = requireRow(
      db
        .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
          "INSERT INTO projects (name, branch, dockerfile, restart_policy, status) VALUES ('p-no-github', 'main', 'Dockerfile', 'unless-stopped', 'stopped') RETURNING id",
        )
        .get(),
    ).id;
    const buildRes = await call("POST", `/api/projects/${noGithubId}/build`);
    expect(buildRes.status).toBe(400);
    expect(await errorMessage(buildRes)).toBe("No GitHub URL configured");

    const noImageId = makeGithubProject("p-no-image");
    const startRes = await call("POST", `/api/projects/${noImageId}/start`);
    expect(startRes.status).toBe(400);
    expect(await errorMessage(startRes)).toBe("No image built yet");
  });

  test("invalid github_url (legacy migration edge) returns 400 BEFORE side effects", async () => {
    db.query(
      "INSERT INTO projects (name, github_url, branch, dockerfile, restart_policy, status) VALUES ('p5', 'https://github.com/owner/repo?branch=main', 'main', 'Dockerfile', 'unless-stopped', 'stopped')",
    ).run();
    const pId = requireRow(
      db
        .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
          "SELECT id FROM projects WHERE name = 'p5'",
        )
        .get(),
    ).id;
    const res = await call("POST", `/api/projects/${pId}/build`);

    expect(res.status).toBe(400);
    const body = z.object({ code: z.string() }).parse(await res.json());
    expect(body.code).toBe("invalid_url");
    expect(statusOf(pId)).toBe("stopped");
  });
});

describe("#119 build-failure classification (pure helpers)", () => {
  describe("buildErrorResponse — /build catch path", () => {
    test("auth-shaped error → 401 with JSON {code, message}", async () => {
      const msg = "ERROR: fatal: Authentication failed for 'https://github.com/owner/repo'";
      const res = buildErrorResponse(msg);
      expect(res.status).toBe(401);
      expect(res.headers.get("content-type") || "").toContain("application/json");
      const body = z.object({ code: z.string(), message: z.string() }).parse(await res.json());
      expect(body.code).toBe("source_credential_required");
      expect(body.message).toBe(msg);
    });

    test("unclassified error → 500 with JSON {error}", async () => {
      const msg = "Docker build failed: 500 some unrelated error";
      const res = buildErrorResponse(msg);
      expect(res.status).toBe(500);
      expect(res.headers.get("content-type") || "").toContain("application/json");
      expect(await res.json()).toEqual({ error: msg });
    });

    test("repository-not-found stays unclassified (different remediation)", async () => {
      const res = buildErrorResponse("remote: Repository not found");
      expect(res.status).toBe(500);
    });
  });

  describe("buildErrorEvents — /run SSE catch path", () => {
    test("auth-shaped error → structured-error event THEN legacy error event", () => {
      const msg = "fatal: could not read Username for 'https://github.com'";
      const events = buildErrorEvents(msg);
      expect(events).toEqual([
        {
          event: "structured-error",
          data: { code: "source_credential_required", message: msg },
        },
        { event: "error", data: msg },
      ]);
    });

    test("unclassified error → only the legacy error event (no structured-error)", () => {
      const msg = "npm ERR! some random failure";
      const events = buildErrorEvents(msg);
      expect(events).toEqual([{ event: "error", data: msg }]);
    });

    test("structured-error precedes error so legacy consumers still terminate", () => {
      const events = buildErrorEvents("fatal: Authentication failed");
      const idxStructured = events.findIndex((e) => e.event === "structured-error");
      const idxError = events.findIndex((e) => e.event === "error");
      expect(idxStructured).toBeLessThan(idxError);
    });
  });
});

describe("POST /api/projects/:id/start", () => {
  async function startWithContainer(state: Record<string, unknown>) {
    db.query("DELETE FROM projects").run();
    const { id } = requireRow(
      db
        .query<{ id: number }, []>(
          "INSERT INTO projects (name, status, container_id) VALUES ('a', 'running', 'C') RETURNING id",
        )
        .get(),
    );
    const methods: string[] = [];
    const docker = async (_input: string | URL | Request, init?: RequestInit) => {
      methods.push(init?.method ?? "GET");
      return Response.json({ State: state });
    };
    const spy = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(docker, { preconnect: () => {} }),
    );
    const response = await call("POST", `/api/projects/${id}/start`);
    spy.mockRestore();
    return { response, methods };
  }

  test("leaves a running container alone", async () => {
    const { response, methods } = await startWithContainer({ Running: true });
    expect(await response.json()).toMatchObject({ already_running: true });
    expect(methods).toEqual(["GET"]);
  });

  test("tries to start a stopped one", async () => {
    const { response } = await startWithContainer({ Running: false, ExitCode: 0 });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "No image built yet" });
  });
});
