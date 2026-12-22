import { parseJsonRecord } from "../test-json";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";

let server: ReturnType<typeof Bun.serve>;
let respond: (url: URL) => Response;
const requests: Array<{ method: string; path: string; auth: string | null }> = [];
const lookup = { method: "GET", path: "/api/projects", auth: "Bearer test-key" };

beforeEach(() => {
  requests.length = 0;
  respond = () => new Response(null, { status: 204 });
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      requests.push({
        method: req.method,
        path: `${url.pathname}${url.search}`,
        auth: req.headers.get("Authorization"),
      });
      if (url.pathname === "/api/projects")
        return Response.json([
          { id: 7, name: "decoy" },
          { id: 8, name: "7" },
          { id: 9, name: "api" },
        ]);
      return respond(url);
    },
  });
});
afterEach(async () => {
  await server.stop(true);
});

async function run(args: string[]) {
  const child = Bun.spawn({
    cmd: [process.execPath, join(import.meta.dir, "../index.ts"), "project", "delete", ...args],
    env: { ...process.env, MOOR_URL: server.url.origin, MOOR_API_KEY: "test-key" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

test("a confirmation that does not match the project name sends no delete", async () => {
  for (const confirm of ["API", "9", "decoy"]) {
    const result = await run(["api", "--confirm", confirm]);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(`--confirm "${confirm}" does not match project name "api"`);
    expect(result.stderr).toContain("Nothing was deleted");
  }
  expect(requests).toEqual([lookup, lookup, lookup]);
});

test("a missing confirmation or bad argument fails before any request", async () => {
  for (const [args, error] of [
    [["api"], "--confirm <name> is required"],
    [
      ["api", "--confirm"],
      "--confirm requires a value; write --confirm=<value> if it starts with --",
    ],
    [["api", "--confirm", "api", "--confirm", "api"], "--confirm may be used only once"],
    [["--confirm", "api"], "Project is required"],
    [["api", "extra", "--confirm", "api"], "Unexpected argument: extra"],
    [["api", "--confirm", "api", "--force"], "Unknown option: --force"],
  ] as const) {
    expect(await run([...args, "--json"])).toEqual({
      exitCode: 1,
      stdout: "",
      stderr: `${JSON.stringify({ error })}\n`,
    });
  }
  expect(requests).toEqual([]);
});

test("deletes the project by name or ID and says the volume data is kept", async () => {
  const human = await run(["api", "--confirm", "api"]);
  expect(human.exitCode).toBe(0);
  expect(human.stderr).toBe("");
  expect(human.stdout).toBe(
    "Deleted project api (id=9). Its Docker volumes and their data are kept.\n",
  );
  expect(await run(["9", "--json", "--confirm", "api"])).toEqual({
    exitCode: 0,
    stdout: `${JSON.stringify({ ok: true, project_deleted: true, id: 9, name: "api", purge_volumes: false })}\n`,
    stderr: "",
  });
  expect(await run(["7", "--confirm", "7", "--json"])).toMatchObject({ exitCode: 0 });
  expect(requests).toEqual([
    lookup,
    { method: "DELETE", path: "/api/projects/9?confirm_name=api", auth: "Bearer test-key" },
    lookup,
    { method: "DELETE", path: "/api/projects/9?confirm_name=api", auth: "Bearer test-key" },
    lookup,
    { method: "DELETE", path: "/api/projects/8?confirm_name=7", auth: "Bearer test-key" },
  ]);
});

test("--purge-volumes asks the server to delete volume data and reports the count", async () => {
  respond = (url) =>
    url.searchParams.get("purge_volumes") === "true"
      ? Response.json({ ok: true, project_deleted: true, volumes_purged: 2 })
      : Response.json({ error: "purge flag missing" }, { status: 400 });
  expect(await run(["api", "--confirm", "api", "--purge-volumes"])).toEqual({
    exitCode: 0,
    stdout: "Deleted project api (id=9) and purged 2 Docker volume(s) with their data.\n",
    stderr: "",
  });
  const json = await run(["api", "--purge-volumes", "--confirm", "api", "--json"]);
  expect(json.exitCode).toBe(0);
  expect(parseJsonRecord(json.stdout)).toEqual({
    ok: true,
    project_deleted: true,
    id: 9,
    name: "api",
    purge_volumes: true,
    volumes_purged: 2,
  });
  expect(requests.filter(({ method }) => method === "DELETE").map(({ path }) => path)).toEqual([
    "/api/projects/9?confirm_name=api&purge_volumes=true",
    "/api/projects/9?confirm_name=api&purge_volumes=true",
  ]);
});

test("an unknown project is reported without a delete", async () => {
  expect(await run(["missing", "--confirm", "missing", "--json"])).toEqual({
    exitCode: 1,
    stdout: "",
    stderr: `${JSON.stringify({ error: 'Project "missing" not found' })}\n`,
  });
  expect(requests).toEqual([lookup]);
});

test("a refused delete says it did not complete and keeps the API error in JSON", async () => {
  const error = "Project not deleted: Docker did not confirm that its container was removed.";
  respond = () => Response.json({ error }, { status: 502 });
  const human = await run(["api", "--confirm", "api"]);
  expect(human.exitCode).toBe(1);
  expect(human.stdout).toBe("");
  expect(human.stderr).toBe(`Error: Deleting project api (id=9) did not complete: ${error}\n`);
  expect(await run(["api", "--confirm", "api", "--json"])).toEqual({
    exitCode: 1,
    stdout: "",
    stderr: `${JSON.stringify({ error, status: 502 })}\n`,
  });
});

test("a partial delete says the project is gone and must not be deleted again", async () => {
  const message = "Project deleted, but: 1 volume(s) failed to purge";
  const body = {
    ok: false,
    project_deleted: true,
    caddy_failed: false,
    volumes_purged: 1,
    volumes_failed: [{ name: "moor-api-data", error: "in use" }],
    message,
    error: message,
  };
  respond = () => Response.json(body, { status: 500 });
  const human = await run(["api", "--confirm", "api", "--purge-volumes"]);
  expect(human.exitCode).toBe(1);
  expect(human.stdout).toBe("");
  expect(human.stderr).toContain("Project api (id=9) is deleted, so do not delete it again.");
  expect(human.stderr).toContain(`Cleanup failed: ${message}`);
  expect(human.stderr).toContain("Purged 1 Docker volume(s).");
  expect(human.stderr).toContain("Not purged, still holding data: moor-api-data.");
  const json = await run(["api", "--confirm", "api", "--purge-volumes", "--json"]);
  expect(json.exitCode).toBe(1);
  expect(json.stdout).toBe("");
  expect(parseJsonRecord(json.stderr)).toEqual({ ...body, status: 500 });
});

test("a partial delete says whether volume data was kept or purged", async () => {
  const message = "Project deleted, but: Caddy reload failed (timeout)";
  respond = (url) =>
    Response.json(
      {
        ok: false,
        project_deleted: true,
        caddy_failed: true,
        volumes_purged: url.searchParams.get("purge_volumes") === "true" ? 2 : 0,
        volumes_failed: [],
        message,
        error: message,
      },
      { status: 500 },
    );
  const kept = await run(["api", "--confirm", "api"]);
  expect(kept.exitCode).toBe(1);
  expect(kept.stderr).toContain("Its Docker volumes and their data are kept.");
  const purged = await run(["api", "--confirm", "api", "--purge-volumes"]);
  expect(purged.exitCode).toBe(1);
  expect(purged.stderr).toContain("Purged 2 Docker volume(s).");
  expect(purged.stderr).not.toContain("Not purged");
});

test("help explains what is irreversible and what happens to volume data", async () => {
  const help = await run(["--help"]);
  expect(help.exitCode).toBe(0);
  expect(help.stdout).toContain("This cannot be undone.");
  expect(help.stdout).toContain("Without it the data is kept");
  expect(requests).toEqual([]);
});
