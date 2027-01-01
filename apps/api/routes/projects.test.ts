process.env.MOOR_DB_PATH = ":memory:";

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Project } from "../deploy";

const { default: db, requireRow } = await import("../db");
const { acquireProjectNameLifecycleLock, startProject, withProjectLifecycleLock } =
  await import("../deploy");
const { changeCaddyRoutes } = await import("../caddy");
const { handleProjects } = await import("./projects");

const CREDENTIALED = "https://x-access-token:TOKEN_AAAA@github.com/owner/repo";
const REDACTED = "https://github.com/owner/repo";

async function call(method: string, path: string, body?: unknown): Promise<Response> {
  const req = new Request(`http://localhost${path}`, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const res = await handleProjects(req, new URL(req.url));
  if (!res) throw new Error(`handleProjects returned null for ${method} ${path}`);
  return res;
}

const IdBody = z.object({ id: z.number() });
const GithubUrlBody = z.object({ github_url: z.string().nullable() });
const SourceCredBody = z.object({ id: z.number(), source_credential_id: z.number().nullable() });

async function errorMessage(res: Response): Promise<string> {
  return z.object({ error: z.string() }).parse(await res.json()).error;
}

function insertProject(name: string, github_url: string | null): { id: number } {
  return requireRow(
    db
      .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
        "INSERT INTO projects (name, github_url, branch, dockerfile, restart_policy) VALUES (?, ?, 'main', 'Dockerfile', 'unless-stopped') RETURNING id",
      )
      .get(name, github_url),
  );
}

function storedUrl(id: number): string | null {
  const row = db
    .query<
      {
        github_url: string | null;
      },
      import("bun:sqlite").SQLQueryBindings[]
    >("SELECT github_url FROM projects WHERE id = ?")
    .get(id);
  return row?.github_url ?? null;
}

test("project reads include assigned ports", async () => {
  db.query("DELETE FROM projects").run();
  const { id } = insertProject("with-port", null);
  db.query(
    "INSERT INTO port_mappings (project_id, host_port, container_port, protocol) VALUES (?, 8181, 80, 'tcp')",
  ).run(id);
  const ports = [{ project_id: id, host_port: 8181, container_port: 80 }];

  expect(await (await call("GET", `/api/projects/${id}`)).json()).toMatchObject({ ports });
  expect(await (await call("GET", "/api/projects")).json()).toMatchObject([{ id, ports }]);
  db.query("DELETE FROM projects").run();
});

describe("project deletion when Docker misbehaves", () => {
  let restoreFetch: () => void = () => {};
  beforeEach(() => {
    db.query("DELETE FROM projects").run();
  });
  afterEach(() => restoreFetch());

  function dockerAnswers(answers: { stop: number; remove: number | Error }): string[] {
    const requests: string[] = [];
    const docker = async (input: string | URL | Request, init?: RequestInit) => {
      const { pathname, search } = new URL(input instanceof Request ? input.url : input);
      requests.push(`${init?.method} ${pathname}${search}`);
      const answer = init?.method === "DELETE" ? answers.remove : answers.stop;
      if (answer instanceof Error) throw answer;
      return new Response(null, { status: answer });
    };
    const spy = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(docker, { preconnect: () => {} }),
    );
    restoreFetch = () => spy.mockRestore();
    return requests;
  }

  function insertRunning(): number {
    const { id } = insertProject("running", null);
    db.query("UPDATE projects SET container_id = 'c1' WHERE id = ?").run(id);
    return id;
  }

  test.each([
    ["Docker refuses", 500],
    ["removal is already in progress", 409],
    ["the request times out", new Error("The operation timed out.")],
  ])("keeps the project for a retry when %s", async (_reason, remove) => {
    const id = insertRunning();
    dockerAnswers({ stop: 204, remove });

    const response = await call("DELETE", `/api/projects/${id}`);

    expect(response.status).toBe(502);
    expect(await errorMessage(response)).toContain("Project not deleted");
    expect(db.query("SELECT container_id FROM projects WHERE id = ?").get(id)).toEqual({
      container_id: "c1",
    });

    restoreFetch();
    dockerAnswers({ stop: 404, remove: 404 });
    expect((await call("DELETE", `/api/projects/${id}`)).status).toBe(204);
    expect(db.query("SELECT id FROM projects WHERE id = ?").get(id)).toBeNull();
  });

  test("a project renamed since it was confirmed keeps its record and container", async () => {
    const id = insertRunning();
    const requests = dockerAnswers({ stop: 204, remove: 204 });

    const refused = await call(
      "DELETE",
      `/api/projects/${id}?confirm_name=before&purge_volumes=true`,
    );

    expect(refused.status).toBe(409);
    expect(await errorMessage(refused)).toContain('it is now named "running", not "before"');
    expect(requests).toEqual([]);
    expect(db.query("SELECT name FROM projects WHERE id = ?").get(id)).toEqual({ name: "running" });
    expect((await call("DELETE", `/api/projects/${id}?confirm_name=running`)).status).toBe(204);
    expect(db.query("SELECT id FROM projects WHERE id = ?").get(id)).toBeNull();
  });

  test("forces removal when stopping fails", async () => {
    const id = insertRunning();
    const requests = dockerAnswers({ stop: 500, remove: 204 });

    expect((await call("DELETE", `/api/projects/${id}`)).status).toBe(204);
    expect(requests).toContain("DELETE /v1.44/containers/c1?force=true");
    expect(db.query("SELECT id FROM projects WHERE id = ?").get(id)).toBeNull();
  });
});

describe("project deletion when the Caddy reload fails", () => {
  const originalHostname = process.env.HOSTNAME;
  beforeEach(() => {
    process.env.HOSTNAME = "moor-test";
  });
  afterEach(() => {
    if (originalHostname === undefined) delete process.env.HOSTNAME;
    else process.env.HOSTNAME = originalHostname;
  });

  test("says the project is gone", async () => {
    const { id } = insertProject("routed", null);
    db.query("UPDATE projects SET domain = 'app.example.com', domain_port = 80 WHERE id = ?").run(
      id,
    );
    const write = spyOn(Bun, "write").mockResolvedValue(0);
    const docker = spyOn(globalThis, "fetch").mockRejectedValue(new Error("docker is down"));

    const response = await call("DELETE", `/api/projects/${id}`);
    write.mockRestore();
    docker.mockRestore();

    expect(response.status).toBe(500);
    const body = z
      .object({ project_deleted: z.literal(true), message: z.string(), error: z.string() })
      .parse(await response.json());
    expect(body.message).toContain("Caddy reload failed");
    expect(body.message).toContain("docker is down");
    expect(body.error).toBe(body.message);
    expect(db.query("SELECT id FROM projects WHERE id = ?").get(id)).toBeNull();
  });
});

describe("project domains", () => {
  const routesPath = join(import.meta.dir, "../../../data/moor-routes");
  const originalHostname = process.env.HOSTNAME;
  const originalRoutes = existsSync(routesPath) ? readFileSync(routesPath, "utf8") : null;
  const ownedByCaddyfile = "moor.example.com";
  let restoreFetch: () => void = () => {};
  let adminReachable = true;

  function routes(): string {
    return readFileSync(routesPath, "utf8");
  }

  beforeEach(() => {
    process.env.HOSTNAME = "moor-test";
    db.query("DELETE FROM projects").run();
    adminReachable = true;
    const exits = { validate: 0, reload: 0 };
    const docker = async (input: string | URL | Request, init?: RequestInit) => {
      const { pathname } = new URL(input instanceof Request ? input.url : input);
      if (pathname.endsWith("/containers/moor-test/json"))
        return Response.json({ Config: { Labels: { "com.docker.compose.project": "moor" } } });
      if (pathname.endsWith("/containers/json")) return Response.json([{ Id: "caddy" }]);
      if (pathname.endsWith("/exec")) {
        const command = /caddy (validate|reload)/.exec(JSON.stringify(init?.body))?.[1];
        return Response.json({ Id: command ?? "cleanup" });
      }
      const rejected = routes().includes(ownedByCaddyfile);
      if (pathname.endsWith("/validate/start")) exits.validate = rejected ? 1 : 0;
      if (pathname.endsWith("/reload/start")) exits.reload = rejected || !adminReachable ? 1 : 0;
      if (pathname.endsWith("/start")) return new Response();
      const ExitCode = pathname.includes("/validate/") ? exits.validate : exits.reload;
      return Response.json({ Running: false, ExitCode });
    };
    const spy = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(docker, { preconnect: () => {} }),
    );
    restoreFetch = () => spy.mockRestore();
  });

  afterEach(() => {
    restoreFetch();
    db.query("DELETE FROM projects").run();
    if (originalHostname === undefined) delete process.env.HOSTNAME;
    else process.env.HOSTNAME = originalHostname;
    if (originalRoutes === null) rmSync(routesPath, { force: true });
    else writeFileSync(routesPath, originalRoutes);
  });

  function create(name: string, domain: string): Promise<Response> {
    return call("POST", "/api/projects", { name, docker_image: "nginx", domain, domain_port: 80 });
  }

  function savedDomains(): unknown[] {
    return db.query("SELECT name, domain, domain_port FROM projects ORDER BY id").all();
  }

  test.each([
    "not a domain {",
    "https://app.example.com",
    "app.example.com:8080",
    "app.example.com/path",
    "a.example.com, b.example.com",
    "app.example.com {\n}\nb.example.com",
    "app..example.com",
    "-app.example.com",
  ])("%p is refused on create and update", async (domain) => {
    const { id } = insertProject("app", null);

    expect((await create("other", domain)).status).toBe(400);
    expect((await call("PUT", `/api/projects/${id}`, { domain })).status).toBe(400);

    expect(savedDomains()).toEqual([{ name: "app", domain: null, domain_port: null }]);
  });

  test("a domain another project uses is refused on create and update", async () => {
    expect((await create("first", "App.Example.com")).status).toBe(201);
    const { id } = insertProject("second", null);

    const created = await create("third", "app.example.com");
    const updated = await call("PUT", `/api/projects/${id}`, { domain: " APP.example.com " });

    expect([created.status, updated.status]).toEqual([409, 409]);
    expect(await errorMessage(updated)).toBe(
      'Domain "app.example.com" is already used by project "first".',
    );
    expect(savedDomains()).toEqual([
      { name: "first", domain: "app.example.com", domain_port: 80 },
      { name: "second", domain: null, domain_port: null },
    ]);
  });

  test("a project keeps a domain saved before these checks when it is edited", async () => {
    const { id } = insertProject("app", null);
    const domain = "example.com, WWW.example.com";
    db.query("UPDATE projects SET domain = ? WHERE id = ?").run(domain, id);

    const response = await call("PUT", `/api/projects/${id}`, { domain, domain_port: 3000 });

    expect(response.status).toBe(200);
    expect(savedDomains()).toEqual([{ name: "app", domain, domain_port: 3000 }]);
  });

  test("routes Caddy rejects are undone, so other projects keep working", async () => {
    await create("first", "first.example.com");
    const second = IdBody.parse(await (await create("second", "second.example.com")).json());
    const accepted = routes();

    const created = await create("third", ownedByCaddyfile);
    expect(created.status).toBe(500);
    expect(await errorMessage(created)).toStartWith("The project was not created.");
    expect(routes()).toBe(accepted);

    const updated = await call("PUT", `/api/projects/${second.id}`, {
      domain: ownedByCaddyfile,
      domain_port: 9000,
      branch: "next",
    });
    expect(updated.status).toBe(500);
    expect(await errorMessage(updated)).toStartWith("The domain and its port were not changed.");
    expect(routes()).toBe(accepted);
    expect(savedDomains()).toEqual([
      { name: "first", domain: "first.example.com", domain_port: 80 },
      { name: "second", domain: "second.example.com", domain_port: 80 },
    ]);

    expect((await create("fourth", "fourth.example.com")).status).toBe(201);
  });

  test("renaming a project that has a domain moves its route", async () => {
    const { id } = IdBody.parse(await (await create("alpha", "alpha.example.com")).json());

    expect((await call("PUT", `/api/projects/${id}`, { name: "beta" })).status).toBe(200);

    expect(routes()).toContain("moor-beta:80");
    expect(routes()).not.toContain("moor-alpha");
  });

  test("a rename is undone when Caddy rejects the routes", async () => {
    const { id } = IdBody.parse(await (await create("alpha", "alpha.example.com")).json());
    insertProject("broken", null);
    db.query("UPDATE projects SET domain = ?, domain_port = 80 WHERE name = 'broken'").run(
      ownedByCaddyfile,
    );

    const response = await call("PUT", `/api/projects/${id}`, { name: "beta" });

    expect(await errorMessage(response)).toStartWith("The name, domain and port were not changed.");
    expect(savedDomains()).toContainEqual({
      name: "alpha",
      domain: "alpha.example.com",
      domain_port: 80,
    });
    expect(routes()).toContain("moor-alpha:80");
  });

  test("saving the same name does not reload Caddy", async () => {
    const { id } = IdBody.parse(await (await create("alpha", "alpha.example.com")).json());
    adminReachable = false;

    expect((await call("PUT", `/api/projects/${id}`, { name: "alpha" })).status).toBe(200);
  });

  test("an edit that kept the old name does not undo a rename made while it waited", async () => {
    const { id } = IdBody.parse(await (await create("alpha", "alpha.example.com")).json());
    const queue = Promise.withResolvers<void>();
    const busy = changeCaddyRoutes(() => queue.promise);
    const edit = call("PUT", `/api/projects/${id}`, { name: "alpha", domain_port: 9000 });
    await Bun.sleep(5);
    const rename = call("PUT", `/api/projects/${id}`, { name: "beta" });
    await Bun.sleep(5);
    queue.resolve();
    await busy;

    expect([(await edit).status, (await rename).status]).toEqual([200, 200]);
    expect(savedDomains()).toEqual([
      { name: "beta", domain: "alpha.example.com", domain_port: 9000 },
    ]);
    expect(routes()).toContain("moor-beta:9000");
  });

  test("a conflicting domain is refused even before its port is known", async () => {
    const waiting = { docker_image: "nginx", domain: "waiting.example.com" };
    const accepted = await call("POST", "/api/projects", { name: "waiting", ...waiting });
    const { id } = IdBody.parse(await accepted.json());
    expect(routes()).not.toContain(waiting.domain);

    const created = await call("POST", "/api/projects", {
      name: "conflict",
      docker_image: "nginx",
      domain: ownedByCaddyfile,
    });
    const updated = await call("PUT", `/api/projects/${id}`, { domain: ownedByCaddyfile });
    expect([created.status, updated.status]).toEqual([500, 500]);

    db.query(
      "INSERT INTO port_mappings (project_id, host_port, container_port, protocol) SELECT id, 8181, 80, 'tcp' FROM projects",
    ).run();
    expect((await create("next", "next.example.com")).status).toBe(201);
    expect(routes()).toContain(waiting.domain);
    expect(routes()).toContain("next.example.com");
  });

  test("a rejected project is removed even if the routes file cannot be restored", async () => {
    await create("app", "app.example.com");
    const write = spyOn(Bun, "write");
    write.mockImplementationOnce(async () => {
      writeFileSync(routesPath, ownedByCaddyfile);
      return 0;
    });
    write.mockRejectedValueOnce(new Error("disk is full"));

    const created = await create("other", ownedByCaddyfile);
    write.mockRestore();

    expect(await errorMessage(created)).toMatch(/^The project was not created.*disk is full/s);
    expect(savedDomains()).toEqual([{ name: "app", domain: "app.example.com", domain_port: 80 }]);
  });

  test("a valid domain stays saved when Caddy cannot reload", async () => {
    adminReachable = false;

    const response = await create("app", "app.example.com");

    expect(response.status).toBe(500);
    expect(await errorMessage(response)).toContain("Manual recovery");
    expect(savedDomains()).toEqual([{ name: "app", domain: "app.example.com", domain_port: 80 }]);
    expect(routes()).toContain("app.example.com");
  });

  test.each(["before", "after"])("a save made just %s a rejected one is kept", async (order) => {
    const { id } = IdBody.parse(await (await create("app", "app.example.com")).json());
    const save = () => call("PUT", `/api/projects/${id}`, { domain: "new.example.com" });
    const reject = () => create("other", ownedByCaddyfile);

    const responses = await Promise.all(
      order === "before" ? [save(), reject()] : [reject(), save()],
    );

    expect(responses.map(({ status }) => status)).toEqual(
      order === "before" ? [200, 500] : [500, 200],
    );
    expect(savedDomains()).toEqual([{ name: "app", domain: "new.example.com", domain_port: 80 }]);
    expect(routes()).toContain("new.example.com");
    expect(routes()).not.toContain(ownedByCaddyfile);
  });
});

describe("project deletion lifecycle serialization", () => {
  beforeEach(() => {
    db.query("DELETE FROM projects").run();
  });

  test("waits for active lifecycle work before deleting the project", async () => {
    const project = insertProject("queued-delete", null);
    let markLockAcquired: () => void = () => {};
    let releaseLock: () => void = () => {};
    const lockAcquired = new Promise<void>((resolve) => {
      markLockAcquired = resolve;
    });
    const lockGate = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    const activeLifecycle = withProjectLifecycleLock(project.id, async () => {
      markLockAcquired();
      await lockGate;
    });
    await lockAcquired;

    let deletionFinished = false;
    const deletion = call("DELETE", `/api/projects/${project.id}`).then((response) => {
      deletionFinished = true;
      return response;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const finishedBeforeRelease = deletionFinished;
    releaseLock();

    const response = await deletion;
    await activeLifecycle;
    expect(finishedBeforeRelease).toBe(false);
    expect(response.status).toBe(204);
    expect(db.query("SELECT id FROM projects WHERE id = ?").get(project.id)).toBeNull();
  });

  test("waits for active project-name lifecycle work before deleting the project", async () => {
    const project = insertProject("name-locked-delete", null);
    const releaseNameLock = await acquireProjectNameLifecycleLock("name-locked-delete");

    let deletionFinished = false;
    const deletion = call("DELETE", `/api/projects/${project.id}`).then((response) => {
      deletionFinished = true;
      return response;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(deletionFinished).toBe(false);

    releaseNameLock();
    const response = await deletion;
    expect(response.status).toBe(204);
    expect(db.query("SELECT id FROM projects WHERE id = ?").get(project.id)).toBeNull();
  });
});

describe("#30 project URL credential redaction", () => {
  beforeEach(() => {
    db.query("DELETE FROM projects").run();
  });

  test("GET /api/projects redacts credentials in the list", async () => {
    insertProject("a", CREDENTIALED);
    const res = await call("GET", "/api/projects");
    const body = z.array(GithubUrlBody).parse(await res.json());
    expect(body).toHaveLength(1);
    const [first] = body;
    expect(first?.github_url).toBe(REDACTED);
  });

  test("GET /api/projects/:id redacts the single record", async () => {
    const p = insertProject("a", CREDENTIALED);
    const res = await call("GET", `/api/projects/${p.id}`);
    const body = GithubUrlBody.parse(await res.json());
    expect(body.github_url).toBe(REDACTED);
  });

  test("DB still contains the credentialed URL after GET", async () => {
    const p = insertProject("a", CREDENTIALED);
    await call("GET", `/api/projects/${p.id}`);
    expect(storedUrl(p.id)).toBe(CREDENTIALED);
  });

  test("PUT echoing the redacted URL back preserves stored credentials", async () => {
    const p = insertProject("a", CREDENTIALED);

    const res = await call("PUT", `/api/projects/${p.id}`, {
      github_url: REDACTED,
      branch: "develop",
    });
    expect(res.status).toBeLessThan(400);
    expect(storedUrl(p.id)).toBe(CREDENTIALED);
    const row = requireRow(
      db
        .query<
          {
            branch: string;
          },
          import("bun:sqlite").SQLQueryBindings[]
        >("SELECT branch FROM projects WHERE id = ?")
        .get(p.id),
    );
    expect(row.branch).toBe("develop");
  });

  test("PUT with only the round-tripped URL is a no-op, not a 400", async () => {
    const p = insertProject("a", CREDENTIALED);
    const res = await call("PUT", `/api/projects/${p.id}`, { github_url: REDACTED });
    expect(res.status).toBeLessThan(400);
    expect(storedUrl(p.id)).toBe(CREDENTIALED);
  });

  test("PUT with a genuinely different URL replaces stored credentials", async () => {
    const p = insertProject("a", CREDENTIALED);
    const res = await call("PUT", `/api/projects/${p.id}`, {
      github_url: "https://github.com/owner/different",
    });
    expect(res.status).toBeLessThan(400);
    expect(storedUrl(p.id)).toBe("https://github.com/owner/different");
  });

  test("PUT with new credentials replaces stored credentials", async () => {
    const p = insertProject("a", CREDENTIALED);
    const rotated = "https://x-access-token:TOKEN_BBBB@github.com/owner/repo";
    await call("PUT", `/api/projects/${p.id}`, { github_url: rotated });
    expect(storedUrl(p.id)).toBe(rotated);
  });

  test("PUT response carries the redacted URL", async () => {
    const p = insertProject("a", CREDENTIALED);
    const res = await call("PUT", `/api/projects/${p.id}`, { branch: "develop" });
    const body = GithubUrlBody.parse(await res.json());
    expect(body.github_url).toBe(REDACTED);
    expect(storedUrl(p.id)).toBe(CREDENTIALED);
  });

  test("POST response is redacted", async () => {
    const res = await call("POST", "/api/projects", {
      name: "fresh",
      github_url: CREDENTIALED,
    });
    expect(res.status).toBe(201);
    const body = GithubUrlBody.extend({ id: z.number() }).parse(await res.json());
    expect(body.github_url).toBe(REDACTED);
    expect(storedUrl(body.id)).toBe(CREDENTIALED);
  });

  test("source-switching is suppressed when github_url is round-tripped", async () => {
    const p = insertProject("a", CREDENTIALED);

    const res = await call("PUT", `/api/projects/${p.id}`, {
      github_url: REDACTED,
      branch: "main",
    });
    expect(res.status).toBeLessThan(400);
    expect(storedUrl(p.id)).toBe(CREDENTIALED);
  });

  test("POST rejects memory_limit_mb below the Docker floor", async () => {
    const res = await call("POST", "/api/projects", {
      name: "mem-low",
      docker_image: "nginx:alpine",
      memory_limit_mb: 4,
    });
    expect(res.status).toBe(400);
    expect(await errorMessage(res)).toContain("memory_limit_mb must be >=");
  });

  test("POST rejects cpus <= 0 (null is the clear signal)", async () => {
    const res = await call("POST", "/api/projects", {
      name: "cpu-zero",
      docker_image: "nginx:alpine",
      cpus: 0,
    });
    expect(res.status).toBe(400);
    expect(await errorMessage(res)).toContain("cpus must be > 0");
  });

  test("POST accepts and persists valid memory_limit_mb and cpus", async () => {
    const res = await call("POST", "/api/projects", {
      name: "limited",
      docker_image: "nginx:alpine",
      memory_limit_mb: 256,
      cpus: 0.5,
    });
    expect(res.status).toBe(201);
    const body = z
      .object({ id: z.number(), memory_limit_mb: z.number(), cpus: z.number() })
      .parse(await res.json());
    expect(body.memory_limit_mb).toBe(256);
    expect(body.cpus).toBe(0.5);
  });

  test("PUT with memory_limit_mb=null clears a previously-set limit", async () => {
    insertProject("clear-test", null);
    const row = requireRow(
      db
        .query<
          {
            id: number;
          },
          import("bun:sqlite").SQLQueryBindings[]
        >("SELECT id FROM projects WHERE name = 'clear-test'")
        .get(),
    );

    await call("PUT", `/api/projects/${row.id}`, { memory_limit_mb: 512 });
    let stored = requireRow(
      db
        .query<
          {
            memory_limit_mb: number | null;
          },
          import("bun:sqlite").SQLQueryBindings[]
        >("SELECT memory_limit_mb FROM projects WHERE id = ?")
        .get(row.id),
    );
    expect(stored.memory_limit_mb).toBe(512);

    const res = await call("PUT", `/api/projects/${row.id}`, { memory_limit_mb: null });
    expect(res.status).toBeLessThan(400);
    stored = requireRow(
      db
        .query<
          {
            memory_limit_mb: number | null;
          },
          import("bun:sqlite").SQLQueryBindings[]
        >("SELECT memory_limit_mb FROM projects WHERE id = ?")
        .get(row.id),
    );
    expect(stored.memory_limit_mb).toBeNull();
  });

  test("PUT with cpus=null clears the limit; PUT without the field leaves it alone", async () => {
    insertProject("cpus-test", null);
    const row = requireRow(
      db
        .query<
          {
            id: number;
          },
          import("bun:sqlite").SQLQueryBindings[]
        >("SELECT id FROM projects WHERE name = 'cpus-test'")
        .get(),
    );
    await call("PUT", `/api/projects/${row.id}`, { cpus: 1.5 });

    await call("PUT", `/api/projects/${row.id}`, { branch: "develop" });
    let stored = requireRow(
      db
        .query<
          {
            cpus: number | null;
          },
          import("bun:sqlite").SQLQueryBindings[]
        >("SELECT cpus FROM projects WHERE id = ?")
        .get(row.id),
    );
    expect(stored.cpus).toBe(1.5);

    await call("PUT", `/api/projects/${row.id}`, { cpus: null });
    stored = requireRow(
      db
        .query<
          {
            cpus: number | null;
          },
          import("bun:sqlite").SQLQueryBindings[]
        >("SELECT cpus FROM projects WHERE id = ?")
        .get(row.id),
    );
    expect(stored.cpus).toBeNull();
  });
});

describe("#112 source_credential_id on projects", () => {
  beforeEach(() => {
    db.query("DELETE FROM projects").run();
    db.query("DELETE FROM source_credentials").run();
  });

  function makeCred(label: string): number {
    const row = requireRow(
      db
        .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
          "INSERT INTO source_credentials (hostname, label, username, secret) VALUES ('github.com', ?, 'x-access-token', 'ghp_a') RETURNING id",
        )
        .get(label),
    );
    return row.id;
  }

  function storedSourceCredId(id: number): number | null {
    const row = db
      .query<
        {
          source_credential_id: number | null;
        },
        import("bun:sqlite").SQLQueryBindings[]
      >("SELECT source_credential_id FROM projects WHERE id = ?")
      .get(id);
    return row?.source_credential_id ?? null;
  }

  describe("create", () => {
    test("happy path persists source_credential_id and returns it", async () => {
      const credId = makeCred("personal");
      const res = await call("POST", "/api/projects", {
        name: "p1",
        github_url: "https://github.com/owner/repo",
        source_credential_id: credId,
      });
      expect(res.status).toBe(201);
      const body = SourceCredBody.parse(await res.json());
      expect(body.source_credential_id).toBe(credId);
      expect(storedSourceCredId(body.id)).toBe(credId);
    });

    test("rejects non-integer source_credential_id", async () => {
      const res = await call("POST", "/api/projects", {
        name: "p1",
        github_url: "https://github.com/owner/repo",
        source_credential_id: "not-a-number",
      });
      expect(res.status).toBe(400);
    });

    test("rejects source_credential_id pointing to a missing row", async () => {
      const res = await call("POST", "/api/projects", {
        name: "p1",
        github_url: "https://github.com/owner/repo",
        source_credential_id: 99999,
      });
      expect(res.status).toBe(400);
    });

    test("explicit null is accepted on create", async () => {
      const res = await call("POST", "/api/projects", {
        name: "p1",
        github_url: "https://github.com/owner/repo",
        source_credential_id: null,
      });
      expect(res.status).toBe(201);
      const body = SourceCredBody.parse(await res.json());
      expect(body.source_credential_id).toBeNull();
    });

    test("create with docker_image forces source_credential_id to null even if caller sent one", async () => {
      const credId = makeCred("personal");
      const res = await call("POST", "/api/projects", {
        name: "p1",
        docker_image: "nginx:alpine",
        source_credential_id: credId,
      });
      expect(res.status).toBe(201);
      const body = SourceCredBody.parse(await res.json());
      expect(body.source_credential_id).toBeNull();
    });

    test("create with docker_image skips source_credential_id validation (stale/missing id is irrelevant)", async () => {
      const res = await call("POST", "/api/projects", {
        name: "p1",
        docker_image: "nginx:alpine",
        source_credential_id: 99999,
      });
      expect(res.status).toBe(201);
      const body = SourceCredBody.parse(await res.json());
      expect(body.source_credential_id).toBeNull();
    });

    test("save-time validation does NOT enforce host-mismatch or active state", async () => {
      const cred = requireRow(
        db
          .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
            "INSERT INTO source_credentials (hostname, label, username, secret) VALUES ('gitlab.com', 'mismatch', 'oauth2', 'glpat_x') RETURNING id",
          )
          .get(),
      );
      const res = await call("POST", "/api/projects", {
        name: "p1",
        github_url: "https://github.com/owner/repo",
        source_credential_id: cred.id,
      });
      expect(res.status).toBe(201);
      expect(storedSourceCredId(IdBody.parse(await res.json()).id)).toBe(cred.id);
    });
  });

  describe("update", () => {
    test("source_credential_id: null is an explicit unlink", async () => {
      const credId = makeCred("personal");
      const created = await call("POST", "/api/projects", {
        name: "p1",
        github_url: "https://github.com/owner/repo",
        source_credential_id: credId,
      });
      const { id } = IdBody.parse(await created.json());

      const res = await call("PUT", `/api/projects/${id}`, { source_credential_id: null });
      expect(res.status).toBe(200);
      expect(storedSourceCredId(id)).toBeNull();
    });

    test("update with new source_credential_id swaps", async () => {
      const a = makeCred("a");
      const b = makeCred("b");
      const created = await call("POST", "/api/projects", {
        name: "p1",
        github_url: "https://github.com/owner/repo",
        source_credential_id: a,
      });
      const { id } = IdBody.parse(await created.json());
      await call("PUT", `/api/projects/${id}`, { source_credential_id: b });
      expect(storedSourceCredId(id)).toBe(b);
    });

    test("switching to docker_image force-clears github_url AND source_credential_id", async () => {
      const credId = makeCred("personal");
      const created = await call("POST", "/api/projects", {
        name: "p1",
        github_url: "https://github.com/owner/repo",
        source_credential_id: credId,
      });
      const { id } = IdBody.parse(await created.json());

      await call("PUT", `/api/projects/${id}`, { docker_image: "nginx:alpine" });
      const row = requireRow(
        db
          .query<
            {
              github_url: string | null;
              docker_image: string | null;
              source_credential_id: number | null;
            },
            import("bun:sqlite").SQLQueryBindings[]
          >("SELECT github_url, docker_image, source_credential_id FROM projects WHERE id = ?")
          .get(id),
      );
      expect(row.github_url).toBeNull();
      expect(row.docker_image).toBe("nginx:alpine");
      expect(row.source_credential_id).toBeNull();
    });

    test("switching from docker_image to github_url leaves source_credential_id null unless provided", async () => {
      const created = await call("POST", "/api/projects", {
        name: "p1",
        docker_image: "nginx:alpine",
      });
      const { id } = IdBody.parse(await created.json());

      await call("PUT", `/api/projects/${id}`, {
        github_url: "https://github.com/owner/repo",
      });
      expect(storedSourceCredId(id)).toBeNull();
    });

    test("switching from docker_image to github_url with explicit source_credential_id pins it", async () => {
      const credId = makeCred("personal");
      const created = await call("POST", "/api/projects", {
        name: "p1",
        docker_image: "nginx:alpine",
      });
      const { id } = IdBody.parse(await created.json());

      await call("PUT", `/api/projects/${id}`, {
        github_url: "https://github.com/owner/repo",
        source_credential_id: credId,
      });
      expect(storedSourceCredId(id)).toBe(credId);
    });

    test("update with invalid source_credential_id returns 400", async () => {
      const created = await call("POST", "/api/projects", {
        name: "p1",
        github_url: "https://github.com/owner/repo",
      });
      const { id } = IdBody.parse(await created.json());

      const res = await call("PUT", `/api/projects/${id}`, { source_credential_id: 99999 });
      expect(res.status).toBe(400);
    });

    test("update switching to docker_image skips source_credential_id validation", async () => {
      const credId = makeCred("personal");
      const created = await call("POST", "/api/projects", {
        name: "p1",
        github_url: "https://github.com/owner/repo",
        source_credential_id: credId,
      });
      const { id } = IdBody.parse(await created.json());

      const res = await call("PUT", `/api/projects/${id}`, {
        docker_image: "nginx:alpine",
        source_credential_id: 99999,
      });
      expect(res.status).toBe(200);
      expect(storedSourceCredId(id)).toBeNull();
    });

    test("Git-to-Git metadata update without source_credential_id keeps the existing id", async () => {
      const credId = makeCred("personal");
      const created = await call("POST", "/api/projects", {
        name: "p1",
        github_url: "https://github.com/owner/repo",
        source_credential_id: credId,
      });
      const { id } = IdBody.parse(await created.json());

      await call("PUT", `/api/projects/${id}`, { branch: "develop" });
      expect(storedSourceCredId(id)).toBe(credId);
    });
  });

  describe("response shape", () => {
    test("GET single project includes source_credential_id", async () => {
      const credId = makeCred("personal");
      const created = await call("POST", "/api/projects", {
        name: "p1",
        github_url: "https://github.com/owner/repo",
        source_credential_id: credId,
      });
      const { id } = IdBody.parse(await created.json());

      const res = await call("GET", `/api/projects/${id}`);
      const body = z
        .object({ source_credential_id: z.number().nullable() })
        .parse(await res.json());
      expect(body.source_credential_id).toBe(credId);
    });

    test("GET list includes source_credential_id on each row", async () => {
      const credId = makeCred("personal");
      await call("POST", "/api/projects", {
        name: "p1",
        github_url: "https://github.com/owner/repo",
        source_credential_id: credId,
      });

      const res = await call("GET", "/api/projects");
      const body = z
        .array(z.object({ source_credential_id: z.number().nullable() }))
        .parse(await res.json());
      const [first] = body;
      expect(first?.source_credential_id).toBe(credId);
    });
  });
});

describe("command/entrypoint override on projects", () => {
  beforeEach(() => {
    db.query("DELETE FROM projects").run();
  });

  function storedRaw(id: number): { command: string | null; entrypoint: string | null } {
    return requireRow(
      db
        .query<
          {
            command: string | null;
            entrypoint: string | null;
          },
          import("bun:sqlite").SQLQueryBindings[]
        >("SELECT command, entrypoint FROM projects WHERE id = ?")
        .get(id),
    );
  }

  test("POST persists command/entrypoint as JSON; response presents them as arrays", async () => {
    const res = await call("POST", "/api/projects", {
      name: "tunnel",
      docker_image: "cloudflare/cloudflared:latest",
      command: ["tunnel", "run"],
      entrypoint: ["/bin/tini", "--"],
    });
    expect(res.status).toBe(201);
    const body = z
      .object({
        id: z.number(),
        command: z.array(z.string()).nullable(),
        entrypoint: z.array(z.string()).nullable(),
      })
      .parse(await res.json());
    expect(body.command).toEqual(["tunnel", "run"]);
    expect(body.entrypoint).toEqual(["/bin/tini", "--"]);

    expect(storedRaw(body.id).command).toBe('["tunnel","run"]');
  });

  test("POST without command/entrypoint stores NULL and presents null", async () => {
    const res = await call("POST", "/api/projects", {
      name: "plain",
      docker_image: "nginx:alpine",
    });
    const body = z
      .object({ id: z.number(), command: z.unknown(), entrypoint: z.unknown() })
      .parse(await res.json());
    expect(body.command).toBeNull();
    expect(body.entrypoint).toBeNull();
    expect(storedRaw(body.id).command).toBeNull();
  });

  test("POST rejects a non-array command", async () => {
    const res = await call("POST", "/api/projects", {
      name: "bad",
      docker_image: "nginx:alpine",
      command: "tunnel run",
    });
    expect(res.status).toBe(400);
    expect(await errorMessage(res)).toContain("command must be an array");
  });

  test("PUT sets command, and [] or null clears it back to the image default", async () => {
    const created = await call("POST", "/api/projects", {
      name: "p",
      docker_image: "nginx:alpine",
    });
    const { id } = IdBody.parse(await created.json());

    await call("PUT", `/api/projects/${id}`, { command: ["serve", "--port", "8080"] });
    expect(storedRaw(id).command).toBe('["serve","--port","8080"]');

    await call("PUT", `/api/projects/${id}`, { command: [] });
    expect(storedRaw(id).command).toBeNull();

    await call("PUT", `/api/projects/${id}`, { command: ["x"] });
    await call("PUT", `/api/projects/${id}`, { command: null });
    expect(storedRaw(id).command).toBeNull();
  });

  test("PUT without the command field leaves the stored override untouched", async () => {
    const created = await call("POST", "/api/projects", {
      name: "p",
      docker_image: "nginx:alpine",
      command: ["keep", "me"],
    });
    const { id } = IdBody.parse(await created.json());
    await call("PUT", `/api/projects/${id}`, { branch: "develop" });
    expect(storedRaw(id).command).toBe('["keep","me"]');
  });
});

describe("project request body validation", () => {
  beforeEach(() => {
    db.query("DELETE FROM projects").run();
  });

  async function rawCall(method: string, path: string, body: string): Promise<Response> {
    const req = new Request(`http://localhost${path}`, {
      method,
      headers: { "Content-Type": "application/json" },
      body,
    });
    const res = await handleProjects(req, new URL(req.url));
    if (!res) throw new Error(`handleProjects returned null for ${method} ${path}`);
    return res;
  }

  function projectCount(): number {
    return db.query("SELECT id FROM projects").all().length;
  }

  test("POST rejects a body that is not a JSON object", async () => {
    const res = await call("POST", "/api/projects", null);
    expect(res.status).toBe(400);
    expect(await errorMessage(res)).toBe("request body must be a JSON object");
    expect(projectCount()).toBe(0);
  });

  test("POST rejects malformed JSON", async () => {
    const res = await rawCall("POST", "/api/projects", "{bad");
    expect(res.status).toBe(400);
    expect(await errorMessage(res)).toBe("invalid JSON body");
    expect(projectCount()).toBe(0);
  });

  test("POST rejects a non-string name", async () => {
    const res = await call("POST", "/api/projects", { name: 123, docker_image: "nginx:alpine" });
    expect(res.status).toBe(400);
    expect(await errorMessage(res)).toBe("name must be a string");
    expect(projectCount()).toBe(0);
  });

  test("PUT rejects a non-numeric memory_limit_mb without changing the project", async () => {
    const p = insertProject("validated", null);
    const res = await call("PUT", `/api/projects/${p.id}`, { memory_limit_mb: "x" });
    expect(res.status).toBe(400);
    expect(await errorMessage(res)).toBe("memory_limit_mb must be an integer or null");
    const row = db
      .query<{ memory_limit_mb: number | null }, import("bun:sqlite").SQLQueryBindings[]>(
        "SELECT memory_limit_mb FROM projects WHERE id = ?",
      )
      .get(p.id);
    expect(row).toEqual({ memory_limit_mb: null });
  });

  test("PUT rejects names POST would reject without renaming the project", async () => {
    const p = insertProject("keep-name", null);
    for (const name of ["", "has space", "line\nbreak", "{brace}", "-leading"]) {
      const res = await call("PUT", `/api/projects/${p.id}`, { name });
      expect(res.status).toBe(400);
      expect(await errorMessage(res)).toBe(
        "name must be alphanumeric (hyphens and underscores allowed)",
      );
    }
    const row = db
      .query<{ name: string }, import("bun:sqlite").SQLQueryBindings[]>(
        "SELECT name FROM projects WHERE id = ?",
      )
      .get(p.id);
    expect(row).toEqual({ name: "keep-name" });
  });

  test("PUT rejects a domain_port that is not a positive integer", async () => {
    const p = insertProject("port-check", null);
    for (const domain_port of [0, -3, 8080.5, "8080"]) {
      const res = await call("PUT", `/api/projects/${p.id}`, { domain_port });
      expect(res.status).toBe(400);
      expect(await errorMessage(res)).toBe("domain_port must be a positive integer or null");
    }
    const row = db
      .query<{ domain_port: number | null }, import("bun:sqlite").SQLQueryBindings[]>(
        "SELECT domain_port FROM projects WHERE id = ?",
      )
      .get(p.id);
    expect(row).toEqual({ domain_port: null });
  });

  test("POST rejects a non-integer domain_port", async () => {
    const res = await call("POST", "/api/projects", {
      name: "port-post",
      docker_image: "nginx:alpine",
      domain_port: 8080.5,
    });
    expect(res.status).toBe(400);
    expect(await errorMessage(res)).toBe("domain_port must be a positive integer or null");
    expect(projectCount()).toBe(0);
  });
});

test("renaming a deployed project cannot move its upstream or change its port", async () => {
  const { id } = insertProject("alpha", null);
  db.query(
    "UPDATE projects SET container_id = 'live', status = 'running', domain = 'app.example.com', domain_port = 80 WHERE id = ?",
  ).run(id);
  db.query(
    "INSERT INTO port_mappings (project_id, host_port, container_port, protocol) VALUES (?, 8888, 80, 'tcp')",
  ).run(id);
  const path = `/api/projects/${id}`;
  const response = await call("PUT", path, { name: "beta", branch: "next" });
  expect(response.status).toBe(409);
  expect(await errorMessage(response)).toContain("container");
  expect((await call("PUT", path, { name: "alpha", cpus: 1 })).status).toBe(200);
  expect(await (await call("GET", path)).json()).toMatchObject({
    name: "alpha",
    branch: "main",
    cpus: 1,
    domain: "app.example.com",
    domain_port: 80,
    container_id: "live",
    ports: [{ host_port: 8888, container_port: 80 }],
  });
});

test("a rename waits for the first deployment to record its container", async () => {
  const { id } = insertProject("first", null);
  let rename: Promise<Response> | undefined;
  await withProjectLifecycleLock(id, async () => {
    rename = call("PUT", `/api/projects/${id}`, { name: "second" });
    await Bun.sleep(5);
    db.query("UPDATE projects SET container_id = 'created' WHERE id = ?").run(id);
  });
  expect((await rename)?.status).toBe(409);
});

test("a project without a container can still be renamed", async () => {
  const { id } = insertProject("unused", null);
  const response = await call("PUT", `/api/projects/${id}`, { name: "renamed" });
  expect(await response.json()).toMatchObject({ name: "renamed" });
});

test("edits that keep the name do not wait for a running deployment", async () => {
  const { id } = insertProject("building", null);
  await withProjectLifecycleLock(id, async () => {
    const edit = call("PUT", `/api/projects/${id}`, { name: "building", branch: "next" });
    const response = await Promise.race([edit, Bun.sleep(100)]);
    expect(response?.status).toBe(200);
  });
});

test("a rename waits for a deployment that holds the project name", async () => {
  const { id } = insertProject("held-name", null);
  const releaseName = await acquireProjectNameLifecycleLock("held-name");
  const rename = call("PUT", `/api/projects/${id}`, { name: "free-name" });
  await Bun.sleep(5);
  const during = await (await call("GET", `/api/projects/${id}`)).json();
  releaseName();
  expect(during).toMatchObject({ name: "held-name" });
  expect((await rename).status).toBe(200);
});

test("a start requested under the old name does not create a container after a rename", async () => {
  const { id } = insertProject("before-rename", null);
  db.query("UPDATE projects SET image_tag = 'nginx:alpine' WHERE id = ?").run(id);
  const project = requireRow(
    db
      .query<Project, import("bun:sqlite").SQLQueryBindings[]>(
        "SELECT * FROM projects WHERE id = ?",
      )
      .get(id),
  );
  expect((await call("PUT", `/api/projects/${id}`, { name: "after-rename" })).status).toBe(200);
  let created = false;
  const result = await startProject(project, {
    requireNotDraining: () => null,
    createAndStartContainer: async () => {
      created = true;
      return "unexpected";
    },
  });
  expect(result.kind === "response" && result.response.status).toBe(404);
  expect(created).toBe(false);
});
