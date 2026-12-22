process.env.MOOR_DB_PATH = ":memory:";

import { beforeEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import type { DeployDeps, Project, ProjectActionResult } from "../deploy";

const { default: db, requireRow } = await import("../db");
const { BuildRun } = await import("../build-runs");
const { acquireProjectNameLifecycleLock, deployProject, withProjectLifecycleLock } =
  await import("../deploy");
const { handleDeploy } = await import("./deploy");
const { handleRuns } = await import("./runs");

function sseStream(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

async function responseText(response: Response): Promise<string> {
  return await response.text();
}

type CheckSource = NonNullable<NonNullable<Parameters<typeof handleDeploy>[2]>["checkSource"]>;

const readable: CheckSource = async () => ({ ok: true, reachable: true, default_branch: "main" });

async function call(
  body: Record<string, unknown>,
  overrides: Parameters<typeof handleDeploy>[2] = {
    requireNotDraining: () => null,
    runProject: async () => {
      throw new Error("runProject was not expected");
    },
  },
): Promise<Response> {
  const req = new Request("http://localhost/api/deploy", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const response = await handleDeploy(req, new URL(req.url), {
    checkSource: readable,
    ...overrides,
  });
  if (!response) throw new Error("handleDeploy returned null");
  return response;
}

async function preflightCall(
  body: Record<string, unknown>,
  checkSource: CheckSource = readable,
): Promise<Response> {
  const req = new Request("http://localhost/api/deploy/preflight", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const response = await handleDeploy(req, new URL(req.url), { checkSource });
  if (!response) throw new Error("handleDeploy returned null");
  return response;
}

async function getRun(runId: number): Promise<Record<string, unknown>> {
  const req = new Request(`http://localhost/api/runs/${runId}`, { method: "GET" });
  const response = await handleRuns(req, new URL(req.url));
  if (!response) throw new Error("handleRuns returned null");
  return z.record(z.string(), z.unknown()).parse(await response.json());
}

async function waitForTerminalRun(runId: number): Promise<Record<string, unknown>> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const run = await getRun(runId);
    if (run.status !== "running") return run;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error(`run ${runId} did not finish`);
}

function realDeployDeps(options: { gate?: Promise<void>; failure?: string }): Partial<DeployDeps> {
  return {
    pullImageStreaming: async (_image, onLine) => {
      onLine("pull complete\n");
      if (options.gate) await options.gate;
      if (options.failure) throw new Error(options.failure);
    },
    createAndStartContainer: async () => "container-agent-smoke",
    waitForStartup: async () => ({ ok: true }),
    autoDetectPorts: async () => [],
    syncCaddyRoutes: async () => {},
  };
}

describe("POST /api/deploy", () => {
  beforeEach(() => {
    db.query("DELETE FROM projects").run();
    db.query("DELETE FROM source_credentials").run();
    db.query("DELETE FROM drain_state").run();
  });

  test("POST /api/deploy/preflight returns a ready create plan without side effects", async () => {
    const response = await preflightCall({ name: "app", docker_image: "nginx:alpine" });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ready: true,
      action: "create",
      project_name: "app",
      project_id: null,
      blockers: [],
    });
    expect(db.query("SELECT id FROM projects").get()).toBeNull();
  });

  test("POST /api/deploy/preflight reports project conflicts and invalid requests", async () => {
    db.query(
      "INSERT INTO projects (name, docker_image, branch) VALUES ('app', 'nginx:old', 'main')",
    ).run();

    const conflict = await preflightCall({ name: "app", docker_image: "nginx:new" });
    expect(await conflict.json()).toMatchObject({
      ready: false,
      action: "update",
      blockers: [{ code: "project_exists" }],
    });

    const invalid = await preflightCall({
      name: "bad",
      github_url: "https://github.com/owner/repo/tree/main",
    });
    const invalidBody = z
      .object({ ready: z.boolean(), blockers: z.array(z.object({ code: z.string() })) })
      .parse(await invalid.json());
    expect(invalidBody.ready).toBe(false);
    expect(invalidBody.blockers[0]?.code).toBe("invalid_request");
    expect(db.query("SELECT COUNT(*) AS count FROM projects").get()).toEqual({ count: 1 });
  });

  test("preflight allows an explicit source switch on an existing project", async () => {
    db.query(
      "INSERT INTO projects (name, docker_image, branch) VALUES ('app', 'nginx:old', 'main')",
    ).run();
    const toGithub = await preflightCall({
      name: "app",
      github_url: "https://github.com/acme/app",
      update_existing: true,
      run: false,
    });
    expect(await toGithub.json()).toMatchObject({
      ready: true,
      action: "update",
      next_action: "Run moor project deploy app --update-existing --no-run with the same options.",
    });

    db.query("UPDATE projects SET github_url = ?, docker_image = NULL WHERE name = 'app'").run(
      "https://github.com/acme/app",
    );
    const toDocker = await preflightCall({
      name: "app",
      docker_image: "nginx:new",
      update_existing: true,
      run: false,
    });
    expect(await toDocker.json()).toMatchObject({ ready: true, action: "update" });
  });

  test("empty optional sources preserve the existing project source", async () => {
    const github_url = "https://github.com/acme/repo";
    for (const source of [{ github_url }, { docker_image: "alpine" }]) {
      db.query("DELETE FROM projects").run();
      expect((await call({ name: "app", ...source, run: false })).status).toBe(200);
      const update = {
        name: "app",
        update_existing: true,
        github_url: "",
        docker_image: "",
        run: false,
      };
      expect(await (await preflightCall(update)).json()).toMatchObject({ ready: true });
      expect((await call(update)).status).toBe(200);
      expect(
        db.query("SELECT github_url, docker_image FROM projects WHERE name = 'app'").get(),
      ).toMatchObject(source);
    }
  });

  test("a blank optional source does not conflict with an explicit source on create", async () => {
    const input = { name: "app", github_url: "   ", docker_image: "alpine", run: false };
    expect(await (await preflightCall(input)).json()).toMatchObject({ ready: true });
    expect((await call(input)).status).toBe(200);
    expect(
      db.query("SELECT github_url, docker_image FROM projects WHERE name = 'app'").get(),
    ).toEqual({ github_url: null, docker_image: "alpine" });
  });

  test("source-less updates allow saving or starting a cached image", async () => {
    db.query("INSERT INTO projects (name) VALUES ('app')").run();
    const update = { name: "app", update_existing: true };
    expect(await (await preflightCall(update)).json()).toMatchObject({
      ready: false,
      blockers: [{ code: "source_required" }],
    });
    const saved = { ...update, run: false, env: { MODE: "demo" } };
    expect(await (await preflightCall(saved)).json()).toMatchObject({ ready: true });
    expect((await call(saved)).status).toBe(200);
    db.query("UPDATE projects SET image_tag = 'app:cached' WHERE name = 'app'").run();
    expect(await (await preflightCall(update)).json()).toMatchObject({ ready: true });
    const response = await call(update, {
      requireNotDraining: () => null,
      runProject: async (project) => {
        expect(project.image_tag).toBe("app:cached");
        return { kind: "json", body: { message: "Container started" } };
      },
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("Container started");
  });

  test("a redacted URL still uses the stored legacy credential during preflight", async () => {
    db.query("INSERT INTO projects (name, github_url) VALUES ('app', ?)").run(
      "https://user:legacy-token@github.com/acme/repo",
    );
    const input = {
      name: "app",
      github_url: "https://github.com/acme/repo",
      update_existing: true,
    };
    expect(await (await preflightCall(input)).json()).toMatchObject({ ready: true });
    const conflict = await preflightCall({ ...input, source_credential_id: 42 });
    const body = await conflict.json();
    expect(body).toMatchObject({
      ready: false,
      blockers: [{ code: "embedded_credentials_conflict" }],
    });
    expect(JSON.stringify(body)).not.toContain("legacy-token");
  });

  test("preflight and deployment reject invalid or missing credential ids before saving", async () => {
    const input = { name: "app", github_url: "https://github.com/acme/repo", run: false };
    for (const id of [0, -1, 1.5, "7", {}]) {
      const invalid = { ...input, source_credential_id: id };
      expect(await (await preflightCall(invalid)).json()).toMatchObject({
        ready: false,
        blockers: [{ code: "invalid_request" }],
      });
      expect((await call(invalid)).status).toBe(400);
    }
    const missing = { ...input, source_credential_id: 99999 };
    expect(await (await preflightCall(missing)).json()).toMatchObject({
      ready: false,
      blockers: [{ code: "credential_not_found" }],
    });
    expect((await call(missing)).status).toBe(400);
    expect(db.query("SELECT id FROM projects").get()).toBeNull();
    expect(
      await (await preflightCall({ ...input, source_credential_id: null })).json(),
    ).toMatchObject({ ready: true });
  });

  test("POST /api/deploy/preflight catches an inactive pinned source credential", async () => {
    const credential = requireRow(
      db
        .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
          "INSERT INTO source_credentials (hostname, label, username, secret, state) VALUES ('github.com', 'work', 'x-access-token', 'ghp_test', 'failed') RETURNING id",
        )
        .get(),
    );

    const deferred = await preflightCall({
      name: "private-app",
      github_url: "https://github.com/acme/private-app",
      source_credential_id: credential.id,
      run: false,
    });
    expect(await deferred.json()).toMatchObject({ ready: true, blockers: [] });
    const response = await preflightCall({
      name: "private-app",
      github_url: "https://github.com/acme/private-app",
      source_credential_id: credential.id,
    });
    expect(await response.json()).toMatchObject({
      ready: false,
      blockers: [{ code: "credential_not_active", source_credential_id: credential.id }],
    });
    expect(db.query("SELECT id FROM projects").get()).toBeNull();
  });

  test("POST /api/deploy rejects an inactive pinned source before mutating the project", async () => {
    const credential = requireRow(
      db
        .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
          "INSERT INTO source_credentials (hostname, label, username, secret, state) VALUES ('github.com', 'work', 'x-access-token', 'ghp_test', 'failed') RETURNING id",
        )
        .get(),
    );

    const response = await call({
      name: "private-app",
      github_url: "https://github.com/acme/private-app",
      source_credential_id: credential.id,
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      ok: false,
      code: "credential_not_active",
      source_credential_id: credential.id,
    });
    expect(db.query("SELECT id FROM projects").get()).toBeNull();
  });

  test("a repository Moor cannot deploy is blocked before a project is created", async () => {
    const input = { name: "app", github_url: "https://github.com/acme/app" };
    const cases: Array<[Awaited<ReturnType<CheckSource>>, string, string]> = [
      [
        { ok: false, code: "source_credential_required", hostname: "github.com" },
        "source_credential_required",
        "private or does not exist",
      ],
      [
        { ok: true, reachable: true, auto_selected_credential_id: 8 },
        "source_credential_required",
        "source_credential_id=8 (add --source-credential-id 8 to moor project deploy)",
      ],
      [{ ok: false, code: "branch_not_found", branch: "main" }, "branch_not_found", '"main"'],
      [
        { ok: false, code: "repo_not_found_or_not_scoped", source_credential_id: 8 },
        "repo_not_found_or_not_scoped",
        "cannot read this repository",
      ],
    ];
    for (const [result, code, message] of cases) {
      const checkSource: CheckSource = async () => result;
      const plan = await (await preflightCall(input, checkSource)).text();
      expect(JSON.parse(plan)).toMatchObject({ ready: false, blockers: [{ code }] });
      expect(plan).toContain(JSON.stringify(message).slice(1, -1));
      const deployed = await call(input, { checkSource });
      expect(deployed.status).toBe(400);
      expect(await deployed.json()).toMatchObject({ code });
    }
    expect(db.query("SELECT id FROM projects").get()).toBeNull();
  });

  test("a new project builds the repository's default branch unless one is given", async () => {
    const requested: Array<string | undefined> = [];
    const built: string[] = [];
    const overrides: Parameters<typeof handleDeploy>[2] = {
      checkSource: async ({ branch }) => {
        requested.push(branch);
        return { ok: true, reachable: true, default_branch: "master" };
      },
      runProject: (project, input) =>
        deployProject(project, input, {
          ...realDeployDeps({}),
          buildImageStreaming: async (_url, branch) => {
            built.push(branch);
          },
        }),
    };
    const github_url = "https://github.com/acme/app";
    await responseText(await call({ name: "implicit", github_url }, overrides));
    await responseText(await call({ name: "explicit", github_url, branch: "dev" }, overrides));
    await responseText(await call({ name: "explicit", update_existing: true }, overrides));

    expect(built).toEqual(["master", "dev", "dev"]);
    expect(requested).toEqual([undefined, "dev", "dev"]);
    expect(db.query("SELECT name, branch FROM projects ORDER BY name").all()).toEqual([
      { name: "explicit", branch: "dev" },
      { name: "implicit", branch: "master" },
    ]);
  });

  test("an empty repository is blocked before a project is created", async () => {
    const checkSource: CheckSource = async ({ branch }) =>
      branch === undefined
        ? { ok: true, reachable: true }
        : { ok: false, code: "branch_not_found", branch };
    const input = { name: "app", github_url: "https://github.com/acme/app" };
    const response = await call(input, { checkSource });
    expect(await response.json()).toMatchObject({ code: "branch_not_found", branch: "main" });
    expect(db.query("SELECT id FROM projects").get()).toBeNull();
  });

  test("a branch is checked by the ref Docker clones and saved without stray spaces", async () => {
    const requested: Array<string | undefined> = [];
    const overrides: Parameters<typeof handleDeploy>[2] = {
      checkSource: async ({ branch }) => {
        requested.push(branch);
        return { ok: true, reachable: true, default_branch: "master" };
      },
      runProject: async () => ({ kind: "json", body: { message: "Container started" } }),
    };
    const commit = "0123456789abcdef0123456789abcdef01234567";
    const saved: unknown[] = [];
    await call({ name: "app", github_url: "https://github.com/acme/app" }, overrides);
    for (const branch of [" dev ", "  ", "main:apps/web", commit]) {
      await call({ name: "app", update_existing: true, branch }, overrides);
      saved.push(db.query("SELECT branch FROM projects WHERE name = 'app'").get());
    }
    expect(requested).toEqual([undefined, "dev", "dev", "main", undefined]);
    expect(saved).toEqual([
      { branch: "dev" },
      { branch: "dev" },
      { branch: "main:apps/web" },
      { branch: commit },
    ]);
  });

  test("an unreachable Git host does not block a deployment", async () => {
    const input = { name: "app", github_url: "https://github.com/acme/app" };
    const plan = await preflightCall(input, async () => ({
      ok: false,
      code: "network_unreachable",
    }));
    expect(await plan.json()).toMatchObject({ ready: true, blockers: [] });
  });

  test("creates project configuration and runs it through one request", async () => {
    const runCalls: Array<{ project: Project; noCache: boolean }> = [];
    const req = new Request("http://localhost/api/deploy", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "app",
        docker_image: "nginx:alpine",
        env: { NODE_ENV: "production" },
        volumes: [{ name: "data", target: "/data" }],
        files: [{ path: "/etc/app.conf", content: "enabled=true", mode: "0600" }],
        run: true,
      }),
    });

    const response = await handleDeploy(req, new URL(req.url), {
      requireNotDraining: () => null,
      runProject: async (project: Project, input: { noCache: boolean }) => {
        runCalls.push({ project, noCache: input.noCache });
        return {
          kind: "stream",
          stream: sseStream(
            `event: run\ndata: {"run_id":101,"project_id":${project.id},"status":"running"}\n\nevent: log\ndata: "pull complete\\n"\n\nevent: done\ndata: "Container started"\n\n`,
          ),
        } satisfies ProjectActionResult;
      },
    });

    expect(response?.status).toBe(200);
    expect(response?.headers.get("content-type")).toContain("text/event-stream");
    if (!response) throw new Error("missing response");
    const body = await responseText(response);
    expect(runCalls).toHaveLength(1);
    const [runCall] = runCalls;
    if (!runCall) throw new Error("expected one runProject call");
    expect(body).toContain(
      `event: deploy\ndata: {"action":"created","project_id":${runCall.project.id},"project_name":"app","env_keys":["NODE_ENV"],"run":true,"env_changes_pending_restart":false}`,
    );
    expect(body).toContain(
      `event: run\ndata: {"run_id":101,"project_id":${runCall.project.id},"status":"running"}`,
    );
    expect(body).toContain('event: log\ndata: "pull complete\\n"');
    expect(runCall.noCache).toBe(false);
    expect(runCall.project.docker_image).toBe("nginx:alpine");

    const env = requireRow(
      db
        .query<
          {
            key: string;
            value: string;
          },
          import("bun:sqlite").SQLQueryBindings[]
        >("SELECT key, value FROM env_vars")
        .get(),
    );
    expect(env).toEqual({ key: "NODE_ENV", value: "production" });
    expect(db.query("SELECT name, target FROM project_volumes").get()).toEqual({
      name: "data",
      target: "/data",
    });
    expect(db.query("SELECT path, content, mode FROM project_files").get()).toEqual({
      path: "/etc/app.conf",
      content: "enabled=true",
      mode: "0600",
    });
  });

  test("returns 202 with a run id while draining the deployment in the background", async () => {
    let releaseRun: () => void = () => {};
    const runGate = new Promise<void>((resolve) => {
      releaseRun = resolve;
    });
    let runStarted = false;
    const response = await call(
      { name: "app", docker_image: "nginx:alpine", wait: false },
      {
        requireNotDraining: () => null,
        runProject: async () => ({
          kind: "stream",
          runId: 42,
          stream: new ReadableStream<Uint8Array>({
            async start(controller) {
              runStarted = true;
              controller.enqueue(new TextEncoder().encode('event: run\ndata: {"run_id":42}\n\n'));
              await runGate;
              controller.close();
            },
          }),
        }),
      },
    );

    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({
      project_name: "app",
      run_id: 42,
      status: "running",
    });
    expect(runStarted).toBe(true);
    releaseRun();
  });

  test("supports the complete accepted, poll, and success loop", async () => {
    let releasePull: () => void = () => {};
    const pullGate = new Promise<void>((resolve) => {
      releasePull = resolve;
    });
    const response = await call(
      { name: "agent-app", docker_image: "nginx:alpine", wait: false },
      {
        requireNotDraining: () => null,
        runProject: (project, input) =>
          deployProject(project, input, realDeployDeps({ gate: pullGate })),
      },
    );

    expect(response.status).toBe(202);
    const accepted = z
      .object({ run_id: z.number(), project_id: z.number() })
      .parse(await response.json());
    expect(accepted.run_id).toBeGreaterThan(0);
    expect(accepted.project_id).toBeGreaterThan(0);

    const running = await getRun(accepted.run_id);
    expect(running.status).toBe("running");
    expect(running.finished_at).toBeNull();

    releasePull();
    const completed = await waitForTerminalRun(accepted.run_id);
    expect(completed.status).toBe("success");
    expect(completed.exit_code).toBe(0);
    expect(completed.stdout).toContain("pull complete");
  });

  test("preserves a failed deployment for inspection instead of hiding it in acceptance", async () => {
    const response = await call(
      { name: "failed-app", docker_image: "nginx:alpine", wait: false },
      {
        requireNotDraining: () => null,
        runProject: (project, input) =>
          deployProject(project, input, realDeployDeps({ failure: "image pull failed" })),
      },
    );

    expect(response.status).toBe(202);
    const accepted = z.object({ run_id: z.number() }).parse(await response.json());
    const failed = await waitForTerminalRun(accepted.run_id);
    expect(failed.status).toBe("failed");
    expect(failed.exit_code).toBe(1);
    expect(failed.stderr).toContain("image pull failed");
  });

  test("rejects a second deployment while a build run is active", async () => {
    const project = requireRow(
      db
        .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
          "INSERT INTO projects (name, docker_image, branch) VALUES ('app', 'nginx:old', 'main') RETURNING id",
        )
        .get(),
    );
    const active = new BuildRun(project.id);
    try {
      const response = await call({
        name: "app",
        docker_image: "nginx:new",
        update_existing: true,
      });

      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({
        ok: false,
        code: "deployment_in_progress",
        project_id: project.id,
        project_name: "app",
        status: "building",
        message:
          "A deployment is already running for this project. Inspect its latest run before retrying.",
      });
    } finally {
      active.finalize(0);
    }
  });

  test("clears saved settings without a run and leaves omitted ones", async () => {
    db.query(
      "INSERT INTO source_credentials (id, hostname, label, username, secret) VALUES (42, 'github.com', 'work', 'user', 'secret')",
    ).run();
    db.query(
      `INSERT INTO projects (name, github_url, branch, memory_limit_mb, cpus, source_credential_id, command, entrypoint)
       VALUES ('app', 'https://github.com/acme/app', 'dev', 256, 0.5, 42, '["serve"]', '["node"]')`,
    ).run();

    const response = await call({
      name: "app",
      memory_limit_mb: null,
      cpus: null,
      source_credential_id: null,
      command: [],
      entrypoint: null,
      run: false,
      update_existing: true,
    });

    expect(response.status).toBe(200);
    await response.text();
    expect(
      db
        .query(
          "SELECT github_url, branch, memory_limit_mb, cpus, source_credential_id, command, entrypoint FROM projects",
        )
        .get(),
    ).toEqual({
      github_url: "https://github.com/acme/app",
      branch: "dev",
      memory_limit_mb: null,
      cpus: null,
      source_credential_id: null,
      command: null,
      entrypoint: null,
    });
  });

  test("rejects drain before creating or updating configuration", async () => {
    const response = await call(
      { name: "app", docker_image: "nginx:alpine" },
      {
        requireNotDraining: () =>
          Response.json({ error: "moor is draining", reason: "upgrade" }, { status: 503 }),
        runProject: async () => {
          throw new Error("runProject was not expected");
        },
      },
    );

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "moor is draining", reason: "upgrade" });
    expect(db.query("SELECT id FROM projects").get()).toBeNull();
  });

  test("validates the source and nested configuration before creating a project", async () => {
    const badSource = await call({
      name: "app",
      github_url: "https://github.com/owner/repo/tree/main",
      run: false,
    });
    expect(badSource.status).toBe(400);
    expect(await badSource.json()).toEqual({
      error:
        'github_url must point to /owner/repo (with optional .git); got "/owner/repo/tree/main"',
    });

    const badVolume = await call({
      name: "app",
      docker_image: "nginx:alpine",
      volumes: [{ name: "data", target: "/proc/1" }],
      run: false,
    });
    expect(badVolume.status).toBe(400);

    const badFile = await call({
      name: "app",
      docker_image: "nginx:alpine",
      files: [{ path: "relative", content: "x" }],
      run: false,
    });
    expect(badFile.status).toBe(400);
    expect(db.query("SELECT id FROM projects").get()).toBeNull();
  });

  test("rejects conflicting volumes within one request before creating a project", async () => {
    const response = await call({
      name: "app",
      docker_image: "nginx:alpine",
      volumes: [
        { name: "data", target: "/shared" },
        { name: "cache", target: "/shared" },
      ],
      run: false,
    });

    expect(response.status).toBe(400);
    expect(db.query("SELECT id FROM projects").get()).toBeNull();
    expect(db.query("SELECT id FROM project_volumes").get()).toBeNull();
  });

  test("validates project metadata types before creating a project", async () => {
    const invalidMetadata = [
      { domain: 123 },
      { domain_port: "3000" },
      { restart_policy: "sometimes" },
      { branch: 42 },
    ];

    for (const metadata of invalidMetadata) {
      const response = await call({
        name: "app",
        docker_image: "nginx:alpine",
        run: false,
        ...metadata,
      });
      expect(response.status).toBe(400);
      expect(db.query("SELECT id FROM projects").get()).toBeNull();
    }
  });

  test("rejects blank or colliding env keys before creating a project", async () => {
    const cases = [
      { env: { "  ": "x" }, error: "env keys must be non-empty" },
      { env: { A: "1", " A ": "2" }, error: 'env must not contain duplicate key "A"' },
    ];

    for (const { env, error } of cases) {
      const response = await call({ name: "app", docker_image: "nginx:alpine", env, run: false });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error });
      expect(db.query("SELECT id FROM projects").get()).toBeNull();
    }
  });

  test("stores and reports trimmed deploy env keys", async () => {
    const response = await call({
      name: "app",
      docker_image: "nginx:alpine",
      env: { " PADDED ": "v" },
      run: false,
    });

    expect(response.status).toBe(200);
    expect(await responseText(response)).toContain('"env_keys":["PADDED"]');
    expect(db.query("SELECT key, value FROM env_vars").all()).toEqual([
      { key: "PADDED", value: "v" },
    ]);
  });

  test("requires update_existing before changing an existing project", async () => {
    db.query(
      "INSERT INTO projects (name, docker_image, branch) VALUES ('app', 'nginx:old', 'main')",
    ).run();

    const response = await call({
      name: "app",
      docker_image: "nginx:new",
      run: false,
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error:
        'Project "app" already exists. Pass update_existing: true (moor project deploy app --update-existing) to update it.',
    });
    expect(db.query("SELECT docker_image FROM projects WHERE name = 'app'").get()).toEqual({
      docker_image: "nginx:old",
    });
  });

  test("updates metadata through the same SSE protocol without Docker work when run is false", async () => {
    db.query(
      "INSERT INTO projects (name, docker_image, branch, status) VALUES ('app', 'nginx:old', 'main', 'running')",
    ).run();

    const response = await call({
      name: "app",
      docker_image: "nginx:new",
      env: { FEATURE: "on" },
      run: false,
      update_existing: true,
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const body = await response.text();
    const project = requireRow(
      db
        .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
          "SELECT id FROM projects WHERE name = 'app'",
        )
        .get(),
    );
    expect(body).toContain(
      `event: deploy\ndata: {"action":"updated","project_id":${project.id},"project_name":"app","env_keys":["FEATURE"],"run":false,"env_changes_pending_restart":true}`,
    );
    expect(body).toContain('event: done\ndata: "Configuration saved"');
    expect(db.query("SELECT docker_image FROM projects WHERE name = 'app'").get()).toEqual({
      docker_image: "nginx:new",
    });
  });

  test("merges deploy env values into an existing project", async () => {
    const project = requireRow(
      db
        .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
          "INSERT INTO projects (name, docker_image, branch) VALUES ('app', 'nginx:alpine', 'main') RETURNING id",
        )
        .get(),
    );
    db.query("INSERT INTO env_vars (project_id, key, value) VALUES (?, 'KEEP', 'existing')").run(
      project.id,
    );

    const response = await call({
      name: "app",
      env: { ADD: "new" },
      run: false,
      update_existing: true,
    });

    expect(response.status).toBe(200);
    expect(
      db.query("SELECT key, value FROM env_vars WHERE project_id = ? ORDER BY key").all(project.id),
    ).toEqual([
      { key: "ADD", value: "new" },
      { key: "KEEP", value: "existing" },
    ]);
  });

  test("serializes deploys that concurrently create the same project name", async () => {
    const releaseBarrier = await acquireProjectNameLifecycleLock("same-name");
    let markFirstAtLock: () => void = () => {};
    let markSecondAtLock: () => void = () => {};
    const firstAtLock = new Promise<void>((resolve) => {
      markFirstAtLock = resolve;
    });
    const secondAtLock = new Promise<void>((resolve) => {
      markSecondAtLock = resolve;
    });
    const deps = (markAtLock: () => void): Parameters<typeof handleDeploy>[2] => {
      let drainCalls = 0;
      return {
        requireNotDraining: () => {
          drainCalls += 1;
          if (drainCalls === 1) markAtLock();
          return null;
        },
        runProject: async () => ({ kind: "json", body: { message: "started" } }),
      };
    };

    const first = call(
      {
        name: "same-name",
        docker_image: "nginx:first",
        env: { ORDER: "first" },
        update_existing: true,
      },
      deps(markFirstAtLock),
    );
    await firstAtLock;
    const second = call(
      {
        name: "same-name",
        docker_image: "nginx:second",
        env: { ORDER: "second" },
        update_existing: true,
      },
      deps(markSecondAtLock),
    );
    await secondAtLock;
    const projectBeforeRelease = db.query("SELECT id FROM projects WHERE name = 'same-name'").get();
    releaseBarrier();

    const responses = await Promise.all([first, second]);
    expect(responses.map(({ status }) => status)).toEqual([200, 200]);
    const project = requireRow(
      db
        .query<{ id: number; docker_image: string }, import("bun:sqlite").SQLQueryBindings[]>(
          "SELECT id, docker_image FROM projects WHERE name = 'same-name'",
        )
        .get(),
    );
    expect(projectBeforeRelease).toBeNull();
    expect(project.docker_image).toBe("nginx:second");
    expect(
      db.query("SELECT value FROM env_vars WHERE project_id = ? AND key = 'ORDER'").get(project.id),
    ).toEqual({ value: "second" });
  });

  test("tags pre-stream run failures without dropping their structured fields", async () => {
    const response = await call(
      {
        name: "app",
        github_url: "https://github.com/owner/app",
      },
      {
        requireNotDraining: () => null,
        runProject: async () => ({
          kind: "json",
          status: 400,
          body: {
            ok: false,
            code: "credential_not_active",
            source_credential_id: 42,
            state: "failed",
          },
        }),
      },
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      ok: false,
      code: "credential_not_active",
      source_credential_id: 42,
      state: "failed",
      error:
        '[run] {"ok":false,"code":"credential_not_active","source_credential_id":42,"state":"failed"}',
    });
  });

  test("cancelling the deploy response cancels the wrapped run stream", async () => {
    let cancelledWith: unknown;
    let markComplete: () => void = () => {};
    const completion = new Promise<void>((resolve) => {
      markComplete = resolve;
    });
    const inner = new ReadableStream<Uint8Array>({
      cancel(reason) {
        cancelledWith = reason;
      },
    });
    const response = await call(
      { name: "app", docker_image: "nginx:alpine" },
      {
        requireNotDraining: () => null,
        runProject: async () => ({ kind: "stream", stream: inner, completion }),
      },
    );
    const reader = response.body?.getReader();
    if (!reader) throw new Error("deploy response had no body");

    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toStartWith("event: deploy\n");
    const cancellation = reader.cancel("client disconnected");

    const project = requireRow(
      db
        .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
          "SELECT id FROM projects WHERE name = 'app'",
        )
        .get(),
    );
    let competingLifecycleRan = false;
    const competing = withProjectLifecycleLock(project.id, () => {
      competingLifecycleRan = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(cancelledWith).toBe("client disconnected");
    expect(competingLifecycleRan).toBe(false);

    markComplete();
    await cancellation;
    await competing;
    expect(competingLifecycleRan).toBe(true);
  });

  test("rechecks drain after waiting for an active project lifecycle", async () => {
    const project = requireRow(
      db
        .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
          "INSERT INTO projects (name, docker_image, branch) VALUES ('app', 'nginx:old', 'main') RETURNING id",
        )
        .get(),
    );
    let releaseActive: () => void = () => {};
    let markActive: () => void = () => {};
    const activeGate = new Promise<void>((resolve) => {
      releaseActive = resolve;
    });
    const activeStarted = new Promise<void>((resolve) => {
      markActive = resolve;
    });
    const active = withProjectLifecycleLock(project.id, async () => {
      markActive();
      await activeGate;
    });
    await activeStarted;

    let drainCalls = 0;
    let draining = false;
    let markFirstDrain: () => void = () => {};
    const firstDrain = new Promise<void>((resolve) => {
      markFirstDrain = resolve;
    });
    const pending = call(
      {
        name: "app",
        docker_image: "nginx:new",
        update_existing: true,
      },
      {
        requireNotDraining: () => {
          drainCalls += 1;
          markFirstDrain();
          return draining ? Response.json({ error: "moor is draining" }, { status: 503 }) : null;
        },
        runProject: async () => ({ kind: "json", body: { message: "started" } }),
      },
    );
    await firstDrain;
    draining = true;
    releaseActive();
    await active;

    const response = await pending;
    expect(response.status).toBe(503);
    expect(drainCalls).toBe(2);
    expect(db.query("SELECT docker_image FROM projects WHERE id = ?").get(project.id)).toEqual({
      docker_image: "nginx:old",
    });
  });

  test("holds the project lifecycle lock until the deploy stream finishes", async () => {
    const project = requireRow(
      db
        .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
          "INSERT INTO projects (name, docker_image, branch) VALUES ('app', 'nginx:old', 'main') RETURNING id",
        )
        .get(),
    );
    let closeRunStream: () => void = () => {};
    let markRunStarted: () => void = () => {};
    const runStarted = new Promise<void>((resolve) => {
      markRunStarted = resolve;
    });
    const response = await call(
      {
        name: "app",
        docker_image: "nginx:new",
        update_existing: true,
      },
      {
        requireNotDraining: () => null,
        runProject: async () => ({
          kind: "stream",
          stream: new ReadableStream<Uint8Array>({
            start(controller) {
              closeRunStream = () => controller.close();
              markRunStarted();
            },
          }),
        }),
      },
    );
    await runStarted;

    let competingLifecycleRan = false;
    const competing = withProjectLifecycleLock(project.id, () => {
      competingLifecycleRan = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(competingLifecycleRan).toBe(false);

    closeRunStream();
    await response.text();
    await competing;
    expect(competingLifecycleRan).toBe(true);
  });

  test("accepts an identical existing volume but rejects target drift", async () => {
    await call({
      name: "app",
      docker_image: "nginx:alpine",
      volumes: [{ name: "data", target: "/data" }],
      run: false,
    });

    const idempotent = await call({
      name: "app",
      volumes: [{ name: "data", target: "/data" }],
      run: false,
      update_existing: true,
    });
    expect(idempotent.status).toBe(200);

    const conflict = await call({
      name: "app",
      volumes: [{ name: "data", target: "/other" }],
      run: false,
      update_existing: true,
    });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({
      error:
        '[volumes] conflict adding data: existing target "/data" differs from requested "/other". Keep the existing target or omit this volume from moor project deploy. To move the mount and keep its data, run moor volume remove app data, then deploy again with --volume data:/other.',
    });
  });

  test("a volume listed twice is added once", async () => {
    const response = await call({
      name: "app",
      docker_image: "nginx:alpine",
      volumes: [
        { name: "data", target: "/data" },
        { name: "data", target: "/data" },
      ],
      run: false,
    });

    expect(response.status).toBe(200);
    expect(db.query("SELECT name, target FROM project_volumes").all()).toEqual([
      { name: "data", target: "/data" },
    ]);
  });

  test("a volume conflict leaves an existing project as it was", async () => {
    await call({
      name: "app",
      docker_image: "nginx:alpine",
      memory_limit_mb: 256,
      env: { MODE: "old" },
      volumes: [{ name: "data", target: "/data" }],
      run: false,
    });
    const saved = () => ({
      project: db.query("SELECT * FROM projects WHERE name = 'app'").get(),
      volumes: db.query("SELECT * FROM project_volumes").all(),
      env: db.query("SELECT key, value FROM env_vars").all(),
    });
    const before = saved();

    for (const volumes of [
      [{ name: "data", target: "/other" }],
      [{ name: "other", target: "/data" }],
      [
        { name: "cache", target: "/cache" },
        { name: "data", target: "/other" },
      ],
    ]) {
      const conflict = await call({
        name: "app",
        docker_image: "nginx:1",
        memory_limit_mb: 512,
        env: { MODE: "new" },
        volumes,
        run: false,
        update_existing: true,
      });
      expect(conflict.status).toBe(409);
      expect(saved()).toEqual(before);
    }
  });

  test("a volume conflict does not leave a new project behind", async () => {
    await call({
      name: "a",
      docker_image: "nginx:alpine",
      volumes: [{ name: "b-c", target: "/data" }],
      run: false,
    });

    const conflict = await call({
      name: "a-b",
      docker_image: "nginx:alpine",
      volumes: [{ name: "c", target: "/data" }],
      run: false,
    });

    expect(conflict.status).toBe(409);
    expect(db.query("SELECT name FROM projects ORDER BY name").all()).toEqual([{ name: "a" }]);
  });
});
