process.env.MOOR_DB_PATH = ":memory:";

import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import type { DeployDeps } from "./deploy";

const { default: db } = await import("./db");
const { deployProject } = await import("./deploy");
const { CaddyRejectedRoutesError } = await import("./caddy");
const { handleDeploy } = await import("./routes/deploy");

const requests: string[] = [];
let restore = () => {};
let fail = "";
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
  const docker = async (input: Request | URL | string, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const path = url.pathname.replace("/v1.44/containers/", "") + url.search;
    requests.push(path);
    if (path === "new/json") return Response.json({ State: { Running: true } });
    if (path === "old/json") return Response.json({ Image: oldImage, State: { Running: true } });
    if (path.startsWith("/v1.44/images/"))
      return Response.json({ Config: { ExposedPorts: { "9090/tcp": {} } } });
    if (path === "json") return Response.json([]);
    if (path === "create?name=moor-app" && typeof init?.body === "string")
      createBody = JSON.parse(init.body);
    if (fail && path.startsWith(fail)) return new Response("failed " + fail, { status: 500 });
    if (path === "create?name=moor-app") return Response.json({ Id: "new" });
    return new Response(null, { status: 204 });
  };
  const spy = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(docker, { preconnect: () => {} }),
  );
  restore = () => spy.mockRestore();
});
afterEach(() => restore());

function stored() {
  return db
    .query(
      "SELECT name,container_id,status,image_tag,domain,domain_port FROM projects WHERE id=301",
    )
    .get();
}

async function redeploy(overrides: Partial<DeployDeps> = {}) {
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
    }),
  });
  const res = await handleDeploy(req, new URL(req.url), {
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
      waitForStartup: async () => ({ ok: false, message: "unhealthy" }),
    });
    expect(stream).toContain("event: error");
    expect(stream).toContain("rolled back");
    expect(stream).not.toContain("event: done");
    expect(requests).toContain("old/stop?t=10");
    expect(requests).not.toContain("old?force=true");
    expect(requests).not.toContain("moor-app?force=true");
    if (failure !== "create?") expect(requests).toContain("new?force=true");
    expect(requests).toContain("old/rename?name=moor-app");
    expect(requests).toContain("old/start");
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

test("a failed route switch reapplies the original routes and release", async () => {
  const routes: unknown[] = [];
  const stream = await redeploy({
    changeCaddyRoutes: (change) =>
      change(async (id, projects) => {
        routes.push([id, projects]);
        throw new Error("route unavailable");
      }),
    syncCaddyRoutes: async () => {
      routes.push("restored");
    },
  });
  expect(stream).toContain("route unavailable");
  expect(stream).toContain("rolled back");
  expect(routes).toEqual([
    [301, [{ id: 301, name: "app", domain: "new.example.com", domain_port: 9090 }]],
    "restored",
  ]);
  expect(stored()).toMatchObject({
    container_id: "old",
    domain: "old.example.com",
    status: "running",
  });
  expect(requests).toContain("old/start");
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
    waitForStartup: async () => ({ ok: false, message: "unhealthy" }),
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

test("a failed rename starts the original container again", async () => {
  fail = "old/rename?name=moor-app-previous";
  const stream = await redeploy();
  expect(stream).toContain("rename failed");
  expect(requests).not.toContain("create?name=moor-app");
  expect(requests).toContain("old/start");
});

test("retirement failure leaves the verified release serving", async () => {
  fail = "old?force=true";
  const stream = await redeploy();
  expect(stream).toContain("Could not remove previous container");
  expect(stream).toContain("event: done");
  expect(requests).not.toContain("new?force=true");
  expect(stored()).toMatchObject({ status: "running", container_id: "new" });
});
