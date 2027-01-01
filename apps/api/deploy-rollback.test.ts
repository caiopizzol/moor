process.env.MOOR_DB_PATH = ":memory:";

import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import type { DeployDeps, Project } from "./deploy";

const { default: db } = await import("./db");
const { CaddyRejectedRoutesError, changeCaddyRoutes } = await import("./caddy");
const {
  acquireProjectNameLifecycleLock,
  deployProject,
  recoverInterruptedReplacements,
  startProject,
} = await import("./deploy");
const { handleDeploy } = await import("./routes/deploy");
const { reconcileProjectStatusAfterInterrupt } = await import("./status-reconciler");

const requests: string[] = [];
let restore = () => {};
let fail = "";
let oldName = "/moor-app";
let oldRunning = true;
let createBody: unknown;
const oldImage = "sha256:" + "a".repeat(64);

beforeEach(() => {
  db.query("DELETE FROM projects").run();
  db.query(
    "INSERT INTO projects (id,name,docker_image,image_tag,container_id,status,domain,domain_port) VALUES (301,'app','app:latest','app:latest','old','running','old.example.com',80)",
  ).run();
  db.query(
    "INSERT INTO port_mappings(project_id,host_port,container_port) VALUES (301,8080,80)",
  ).run();
  db.query("INSERT INTO env_vars(project_id,key,value) VALUES (301,'MODE','old')").run();
  requests.length = 0;
  fail = "";
  oldName = "/moor-app";
  oldRunning = true;
  const docker = async (input: Request | URL | string, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const path = url.pathname.replace("/v1.44/containers/", "") + url.search;
    requests.push(path);
    if (path === "new/json") return Response.json({ State: { Running: true } });
    if (path === "old/json")
      return Response.json({ Name: oldName, Image: oldImage, State: { Running: oldRunning } });
    if (path.startsWith("/v1.44/images/") && fail !== "images")
      return Response.json({ Config: { ExposedPorts: { "9090/tcp": {} } } });
    if (path === "json") return Response.json([]);
    if (path === "create?name=moor-app" && typeof init?.body === "string")
      createBody = JSON.parse(init.body);
    if (fail && (path.startsWith(fail) || path.startsWith(`/v1.44/${fail}/`)))
      return new Response("failed " + fail, { status: 500 });
    if (path === "create?name=moor-app") return Response.json({ Id: "new" });
    if (path.startsWith("old/rename")) oldName = "/" + url.searchParams.get("name");
    if (path === "old/start") oldRunning = true;
    if (path.startsWith("old/stop")) oldRunning = false;
    return new Response(null, { status: 204 });
  };
  const spy = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(docker, { preconnect: () => {} }),
  );
  restore = () => spy.mockRestore();
});
afterEach(() => restore());

const newIsUnhealthy: DeployDeps["waitForStartup"] = async (_projectId, containerId) =>
  containerId === "new" ? { ok: false, message: "unhealthy" } : { ok: true };

function stored() {
  return db
    .query(
      "SELECT name,container_id,status,image_tag,domain,domain_port FROM projects WHERE id=301",
    )
    .get();
}

async function redeploy(
  overrides: Partial<DeployDeps> = {},
  settings: Record<string, unknown> = {},
) {
  const req = new Request("http://localhost/api/deploy", {
    method: "POST",
    body: JSON.stringify({
      name: "app",
      docker_image: "app:latest",
      update_existing: true,
      domain: "new.example.com",
      domain_port: 9090,
      env: { MODE: "new" },
      files: [{ path: "/etc/app", content: "new" }],
      volumes: [{ name: "cache", target: "/cache" }],
      ...settings,
    }),
  });
  const res = await handleDeploy(req, new URL(req.url), {
    checkSource: async () => ({ ok: true, reachable: true, default_branch: "main" }),
    runProject: (project, input) =>
      deployProject(project, input, {
        pullImageStreaming: async () => {},
        waitForStartup: async () => {
          requests.push("verify");
          return { ok: true };
        },
        syncCaddyRoutes: async () => {
          requests.push("route");
        },
        changeCaddyRoutes: (change) =>
          change(async () => {
            requests.push("route");
          }),
        ...overrides,
      }),
  });
  if (!res) throw new Error("No deploy response");
  return res.text();
}

test.each(["create?", "new/archive", "new/start", "unhealthy"])(
  "restores the serving release after %s fails",
  async (failure) => {
    fail = failure;
    const stream = await redeploy({
      waitForStartup: newIsUnhealthy,
    });
    expect(stream).toContain("event: error");
    expect(stream).toContain("rolled back");
    expect(stream).not.toContain("event: done");
    expect(requests).toContain("old/stop?t=10");
    expect(requests).not.toContain("old?force=true");
    expect(requests).not.toContain("moor-app?force=true");
    if (failure !== "create?") expect(requests).toContain("new?force=true");
    expect([oldName, oldRunning]).toEqual(["/moor-app", true]);
    expect(stored()).toMatchObject({
      container_id: "old",
      status: "running",
      image_tag: oldImage,
      domain: "old.example.com",
      domain_port: 80,
    });
    expect(db.query("SELECT value FROM env_vars").all()).toEqual([{ value: "old" }]);
    expect(db.query("SELECT host_port FROM port_mappings").all()).toEqual([{ host_port: 8080 }]);
    expect(db.query("SELECT * FROM project_files").all()).toEqual([]);
    expect(db.query("SELECT * FROM project_volumes").all()).toEqual([]);
    expect(db.query("SELECT exit_code FROM runs WHERE project_id=301").get()).toEqual({
      exit_code: 1,
    });
  },
);

test("retires the old container only after startup and routing succeed", async () => {
  let during: unknown;
  const stream = await redeploy({
    waitForStartup: async () => {
      during = stored();
      requests.push("verify");
      return { ok: true };
    },
  });
  expect(stream).toContain("event: done");
  expect(during).toMatchObject({ container_id: "old", domain: "old.example.com" });
  expect(requests.indexOf("old/stop?t=10")).toBeLessThan(requests.indexOf("new/start"));
  expect(requests.slice(-4)).toEqual(["verify", "route", "new/json", "old?force=true"]);
  expect(createBody).toMatchObject({
    Env: ["MODE=new"],
    HostConfig: { PortBindings: { "9090/tcp": [{ HostPort: "9090" }] } },
  });
  expect(stored()).toMatchObject({
    container_id: "new",
    status: "running",
    domain: "new.example.com",
  });
  expect(db.query("SELECT value FROM env_vars").all()).toEqual([{ value: "new" }]);
  expect(db.query("SELECT host_port FROM port_mappings").all()).toEqual([{ host_port: 9090 }]);
});

test("promotion keeps a project edit made while the app was starting", async () => {
  const stream = await redeploy({
    waitForStartup: async () => {
      db.query("UPDATE projects SET domain_port = 7000 WHERE id = 301").run();
      return { ok: true };
    },
  });
  expect(stream).toContain("event: done");
  expect(stream).toContain("Route: new.example.com -> :7000");
  expect(stored()).toMatchObject({
    container_id: "new",
    domain: "new.example.com",
    domain_port: 7000,
  });
});

test("promotion keeps a source edit that the deployed source would clear", async () => {
  db.query(
    "UPDATE projects SET docker_image=NULL, github_url='https://github.com/acme/app' WHERE id=301",
  ).run();
  const stream = await redeploy({
    waitForStartup: async () => {
      db.query("UPDATE projects SET github_url='https://github.com/acme/next' WHERE id=301").run();
      return { ok: true };
    },
  });
  expect(stream).toContain("event: done");
  expect(
    db.query("SELECT container_id,github_url,docker_image,domain FROM projects WHERE id=301").get(),
  ).toEqual({
    container_id: "new",
    github_url: "https://github.com/acme/next",
    docker_image: null,
    domain: "new.example.com",
  });
});

test("a repository edited during a deployment does not get the deployed branch", async () => {
  db.query(
    "UPDATE projects SET docker_image=NULL, github_url='https://github.com/acme/app' WHERE id=301",
  ).run();
  const stream = await redeploy(
    {
      resolveCredentialForBuild: () => ({
        ok: true,
        value: { cloneUrl: "https://github.com/acme/app", used_credential_id: null },
      }),
      buildImageStreaming: async () => {
        db.query(
          "UPDATE projects SET github_url='https://github.com/acme/next' WHERE id=301",
        ).run();
      },
    },
    { docker_image: undefined, branch: "release", dockerfile: "app.Dockerfile" },
  );
  expect(stream).toContain("event: done");
  expect(
    db.query("SELECT container_id,github_url,branch,dockerfile FROM projects WHERE id=301").get(),
  ).toEqual({
    container_id: "new",
    github_url: "https://github.com/acme/next",
    branch: "main",
    dockerfile: "Dockerfile",
  });
});

test("removing the domain keeps a port edit made while the app was starting", async () => {
  const stream = await redeploy(
    {
      waitForStartup: async () => {
        db.query("UPDATE projects SET domain_port = 7000 WHERE id = 301").run();
        return { ok: true };
      },
    },
    { domain: null, domain_port: undefined },
  );
  expect(stream).toContain("event: done");
  expect(stored()).toMatchObject({ container_id: "new", domain: null, domain_port: 7000 });
});

test("a failed route switch reapplies the original routes and release", async () => {
  const routes: unknown[] = [];
  const stream = await redeploy({
    changeCaddyRoutes: (change) =>
      change(async (id) => {
        routes.push([id, stored()]);
        throw new Error("route unavailable");
      }),
    syncCaddyRoutes: async () => {
      routes.push("restored");
    },
  });
  expect(stream).toContain("route unavailable");
  expect(stream).toContain("rolled back");
  expect(routes).toEqual([
    [301, expect.objectContaining({ domain: "new.example.com", domain_port: 9090 })],
    "restored",
  ]);
  expect(stored()).toMatchObject({
    container_id: "old",
    domain: "old.example.com",
    status: "running",
  });
  expect(requests).toContain("old/start");
});

test("writes the new routes before the new release is recorded", async () => {
  let routes = "";
  const write = spyOn(Bun, "write").mockImplementation(async (_path, content) => {
    if (typeof content === "string") routes = content;
    return routes.length;
  });
  const skipReload = process.env.MOOR_SKIP_CADDY_RELOAD;
  process.env.MOOR_SKIP_CADDY_RELOAD = "1";
  try {
    let recorded: unknown;
    const stream = await redeploy({
      changeCaddyRoutes: (change) =>
        changeCaddyRoutes((applyRoutes) =>
          change(async (id) => {
            await applyRoutes(id);
            recorded = stored();
          }),
        ),
    });
    expect(stream).toContain("event: done");
    expect(recorded).toMatchObject({ container_id: "old", domain: "old.example.com" });
    expect(routes).toContain("new.example.com {\n\treverse_proxy moor-app:9090\n}");
    expect(routes).not.toContain("old.example.com");
  } finally {
    if (skipReload === undefined) delete process.env.MOOR_SKIP_CADDY_RELOAD;
    else process.env.MOOR_SKIP_CADDY_RELOAD = skipReload;
    write.mockRestore();
  }
});

test("routes Caddy rejected are not applied again", async () => {
  const stream = await redeploy({
    changeCaddyRoutes: (change) =>
      change(async () => {
        throw new CaddyRejectedRoutesError("bad routes");
      }),
  });
  expect(stream).toContain("bad routes");
  expect(stream).toContain("rolled back");
  expect(requests).not.toContain("route");
  expect(stored()).toMatchObject({ container_id: "old", domain: "old.example.com" });
});

test("reports a rollback failure without claiming the previous container is running", async () => {
  fail = "old/start";
  const stream = await redeploy({
    waitForStartup: newIsUnhealthy,
    refreshLiveState: async () => {},
  });
  expect(stream).toContain("unhealthy");
  expect(stream).toContain("Rollback failed");
  expect(stream).not.toContain("rolled back");
  expect(stored()).toMatchObject({ status: "error", container_id: "old" });
});

test("a previously stopped container stays stopped on rollback", async () => {
  fail = "new/start";
  const stream = await redeploy({
    inspectContainer: async () => ({ ok: true, state: { Running: false }, imageId: oldImage }),
  });
  expect(stream).toContain("rolled back");
  expect(requests).not.toContain("old/start");
  expect(stored()).toMatchObject({ container_id: "old", status: "stopped" });
});

test("a failed pull never stops the previous container or applies settings", async () => {
  const stream = await redeploy({
    pullImageStreaming: async () => {
      throw new Error("pull failed");
    },
  });
  expect(stream).toContain("pull failed");
  expect(requests).toEqual(["old/json"]);
  expect(stored()).toMatchObject({
    status: "running",
    image_tag: oldImage,
    domain: "old.example.com",
  });
  expect(db.query("SELECT value FROM env_vars").get()).toEqual({ value: "old" });
});

test("a failed image inspection leaves the serving container and its ports alone", async () => {
  fail = "images";
  const stream = await redeploy();
  expect(stream).toContain("Image inspect failed");
  expect(requests).not.toContain("old/stop?t=10");
  expect(stored()).toMatchObject({ status: "running", container_id: "old" });
  expect(db.query("SELECT host_port FROM port_mappings").all()).toEqual([{ host_port: 8080 }]);
});

test("a failed rename leaves the original container running", async () => {
  fail = "old/rename?name=moor-app-previous";
  const stream = await redeploy();
  expect(stream).toContain("rename failed");
  expect(requests).not.toContain("create?name=moor-app");
  expect(requests).not.toContain("old/stop?t=10");
  expect(stored()).toMatchObject({ status: "running", container_id: "old" });
});

test("retirement failure leaves the verified release serving", async () => {
  fail = "old?force=true";
  const stream = await redeploy();
  expect(stream).toContain("Could not remove previous container");
  expect(stream).toContain("event: done");
  expect(requests).not.toContain("new?force=true");
  expect(stored()).toMatchObject({ status: "running", container_id: "new" });
});

test("a stop without a confirmed result starts the original container again", async () => {
  fail = "old/stop";
  const stream = await redeploy();
  expect(stream).toContain("rolled back");
  expect(requests).not.toContain("create?name=moor-app");
  expect(requests.indexOf("old/start")).toBeGreaterThan(requests.indexOf("old/stop?t=10"));
});

test("keeps the failed container's last logs in the deployment output", async () => {
  const stream = await redeploy({
    waitForStartup: newIsUnhealthy,
    getContainerLogs: async (id) => {
      requests.push("logs " + id);
      return { ok: true, logs: "missing DATABASE_URL", lastTimestamp: 0 };
    },
  });
  expect(stream).toContain("missing DATABASE_URL");
  expect(requests.indexOf("logs new")).toBeLessThan(requests.indexOf("new?force=true"));
});

test("keeps the last logs and the error when the startup check itself fails", async () => {
  const stream = await redeploy({
    waitForStartup: async (_projectId, id) => {
      if (id === "new") throw new Error("check broke");
      return { ok: true };
    },
    getContainerLogs: async () => ({ ok: true, logs: "missing DATABASE_URL", lastTimestamp: 0 }),
  });
  expect(stream).toContain("missing DATABASE_URL");
  expect(stream).toContain("check broke. Deployment rolled back");
});

test("a failed log read does not replace the startup error", async () => {
  const stream = await redeploy({
    waitForStartup: newIsUnhealthy,
    getContainerLogs: async () => {
      throw new Error("log read broke");
    },
  });
  expect(stream).toContain("unhealthy. Deployment rolled back");
  expect(stream).not.toContain("log read broke");
});

const interruptedDeps: Partial<DeployDeps> = {
  syncCaddyRoutes: async () => {
    requests.push("route");
  },
};

function interruptReplacement() {
  oldName = "/moor-app-previous-old";
  oldRunning = false;
}

function storedProject(): Project {
  const project = db.query<Project, []>("SELECT * FROM projects WHERE id=301").get();
  if (!project) throw new Error("No project");
  return project;
}

function expectPreviousReleaseRestored() {
  expect(requests.filter((path) => path !== "old/json")).toEqual([
    "moor-app?force=true",
    "old/start",
    "old/rename?name=moor-app",
    "route",
  ]);
  expect([oldName, oldRunning]).toEqual(["/moor-app", true]);
  expect(stored()).toMatchObject({ status: "running", container_id: "old" });
}

test("restores the previous release when Moor starts after an interrupted replacement", async () => {
  interruptReplacement();
  await recoverInterruptedReplacements(interruptedDeps);
  expectPreviousReleaseRestored();
});

test("startup recovery is retried after the previous release could not be started", async () => {
  interruptReplacement();
  fail = "old/start";
  await recoverInterruptedReplacements(interruptedDeps);
  fail = "";
  requests.length = 0;
  await recoverInterruptedReplacements(interruptedDeps);
  expectPreviousReleaseRestored();
});

test("reports a previous release that does not stay up after a rollback", async () => {
  const stream = await redeploy({
    waitForStartup: async (_projectId, id) => ({ ok: false, message: id + " exited" }),
  });
  expect(stream).toContain("new exited. Rollback failed: The previous release did not stay up.");
  expect(stored()).toMatchObject({ status: "error", container_id: "old" });
});

test("rollback does not run a job again that finished before it was stopped", async () => {
  const stream = await redeploy({
    stopContainer: async () => ({ wasRunning: false }),
    waitForStartup: newIsUnhealthy,
  });
  expect(stream).toContain("rolled back");
  expect(requests).not.toContain("old/start");
  expect(stored()).toMatchObject({ status: "stopped", container_id: "old" });
});

test("startup recovery does not start a release that was stopped before the deployment", async () => {
  interruptReplacement();
  db.query("UPDATE projects SET status='stopped' WHERE id=301").run();
  await recoverInterruptedReplacements(interruptedDeps);
  expect(requests).toContain("old/rename?name=moor-app");
  expect(requests).not.toContain("old/start");
  expect(stored()).toMatchObject({ status: "stopped", container_id: "old" });
});

test("startup recovery does not start a release that was stopped while it waited", async () => {
  interruptReplacement();
  const release = await acquireProjectNameLifecycleLock("app");
  const recovery = recoverInterruptedReplacements(interruptedDeps);
  db.query("UPDATE projects SET status='stopped' WHERE id=301").run();
  release();
  await recovery;
  expect(requests).toContain("old/rename?name=moor-app");
  expect(requests).not.toContain("old/start");
  expect(stored()).toMatchObject({ status: "stopped", container_id: "old" });
});

test("stopping does not wait for a project that a deployment still holds", async () => {
  interruptReplacement();
  const release = await acquireProjectNameLifecycleLock("app");
  const stop = new AbortController();
  const recovery = recoverInterruptedReplacements(interruptedDeps, stop.signal);
  stop.abort();
  const finished = await Promise.race([
    recovery.then(() => true),
    Bun.sleep(500).then(() => false),
  ]);
  release();
  await recovery;
  expect(finished).toBe(true);
  expect(requests).toEqual([]);
});

test("a deployment interrupted during a restore leaves the release to be started again", async () => {
  interruptReplacement();
  await reconcileProjectStatusAfterInterrupt(301, "old");
  expect(stored()).toMatchObject({ status: "running", container_id: "old" });
  await recoverInterruptedReplacements(interruptedDeps);
  expectPreviousReleaseRestored();
});

test("a deployment interrupted while Docker is failing keeps a release that still needs restoring", async () => {
  interruptReplacement();
  await reconcileProjectStatusAfterInterrupt(301, "old", async () => ({
    ok: false,
    kind: "error",
    message: "500",
  }));
  expect(stored()).toMatchObject({ status: "running", container_id: "old" });
  await recoverInterruptedReplacements(interruptedDeps);
  expectPreviousReleaseRestored();
});

test("records the previous release's state before replacing it", async () => {
  let during: unknown;
  await redeploy({
    waitForStartup: async () => {
      during = stored();
      return { ok: true };
    },
  });
  expect(during).toMatchObject({ status: "running", container_id: "old" });
  expect(requests.findIndex((path) => path.startsWith("old/rename"))).toBeLessThan(
    requests.indexOf("old/stop?t=10"),
  );
});

test("a failed restore on start keeps the previous release", async () => {
  interruptReplacement();
  fail = "moor-app?force=true";
  const result = await startProject(storedProject(), interruptedDeps);
  expect(result.kind === "response" && result.response.status).toBe(500);
  expect(requests).not.toContain("old?force=true");
  expect(requests).not.toContain("create?name=moor-app");
});

test("startup recovery leaves other containers alone", async () => {
  oldRunning = false;
  await recoverInterruptedReplacements(interruptedDeps);
  expect(requests).toEqual(["old/json"]);
});

test("starting a project restores the release an interrupted replacement kept", async () => {
  interruptReplacement();
  await startProject(storedProject(), interruptedDeps);
  expectPreviousReleaseRestored();
});

test("a deploy after an interrupted replacement can still roll back", async () => {
  interruptReplacement();
  const stream = await redeploy({
    waitForStartup: newIsUnhealthy,
  });
  expect(stream).toContain("rolled back");
  expect(requests).not.toContain("old?force=true");
  expect([oldName, oldRunning]).toEqual(["/moor-app", true]);
  expect(stored()).toMatchObject({ status: "running", container_id: "old" });
});

test("a project without a recorded container replaces a leftover one with its name", async () => {
  db.query("UPDATE projects SET container_id=NULL WHERE id=301").run();
  const result = await deployProject(
    storedProject(),
    { noCache: false },
    {
      ...interruptedDeps,
      pullImageStreaming: async () => {},
      waitForStartup: async () => ({ ok: true }),
    },
  );
  if (result.kind !== "stream") throw new Error("No deploy stream");
  expect(await new Response(result.stream).text()).toContain("event: done");
  expect(requests.indexOf("moor-app?force=true")).toBeGreaterThan(-1);
  expect(requests.indexOf("moor-app?force=true")).toBeLessThan(
    requests.indexOf("create?name=moor-app"),
  );
});
