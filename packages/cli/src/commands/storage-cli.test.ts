import { parseJsonRecord, parseJsonUnknown } from "../test-json";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";

const volume = {
  id: 3,
  project_id: 8,
  name: "data",
  target: "/var/lib/data",
  docker_name: "moor-api-data",
};
const token = {
  id: 4,
  project_id: 8,
  path: "/etc/app/token",
  mode: "0600",
  source: "env",
  env_ref: "TOKEN",
};
const config = {
  id: 5,
  project_id: 8,
  path: "/etc/app/config.json",
  mode: "0644",
  source: "inline",
  env_ref: null,
  content: "inline-secret-value",
};

let server: ReturnType<typeof Bun.serve>;
let volumes: unknown;
let files: unknown;
let respondDelete: () => Response;
const requests: string[] = [];

beforeEach(() => {
  requests.length = 0;
  volumes = [volume];
  files = [token, config];
  respondDelete = () => Response.json({ ok: true });
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      requests.push(`${req.method} ${path}`);
      if (path === "/api/projects")
        return Response.json([
          { id: 7, name: "decoy" },
          { id: 8, name: "api" },
        ]);
      if (req.method === "DELETE") return respondDelete();
      if (path === "/api/projects/8/volumes") return Response.json(volumes);
      if (path === "/api/projects/8/files") return Response.json(files);
      return Response.json({ error: "Wrong endpoint" }, { status: 404 });
    },
  });
});
afterEach(async () => {
  await server.stop(true);
});

async function run(args: string[]) {
  const child = Bun.spawn({
    cmd: [process.execPath, join(import.meta.dir, "../index.ts"), ...args],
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

test("volume list prints each volume's name, target and Docker name", async () => {
  expect(await run(["volume", "list", "api"])).toEqual({
    exitCode: 0,
    stdout: "data\t/var/lib/data\tmoor-api-data\n",
    stderr: "",
  });
  const json = await run(["volume", "list", "8", "--json"]);
  expect(parseJsonUnknown(json.stdout)).toEqual([
    { id: 3, name: "data", target: "/var/lib/data", docker_name: "moor-api-data" },
  ]);
  volumes = [];
  expect((await run(["volume", "list", "api"])).stdout).toBe("No volumes on api.\n");
  expect(requests.filter((request) => request !== "GET /api/projects")).toEqual([
    "GET /api/projects/8/volumes",
    "GET /api/projects/8/volumes",
    "GET /api/projects/8/volumes",
  ]);
});

test("volume remove detaches the volume by name and says its data is kept", async () => {
  const message = `Removed mount config. Docker volume "moor-api-data" preserved.`;
  respondDelete = () => Response.json({ ok: true, docker_name: "moor-api-data", message });
  expect(await run(["volume", "remove", "api", "data"])).toEqual({
    exitCode: 0,
    stdout: "Removed volume data from api. Docker volume moor-api-data and its data are kept.\n",
    stderr: "",
  });
  const json = await run(["volume", "remove", "api", "data", "--json"]);
  expect(json.exitCode).toBe(0);
  expect(parseJsonRecord(json.stdout)).toEqual({
    ok: true,
    docker_name: "moor-api-data",
    message,
    removed: { id: 3, name: "data", target: "/var/lib/data", docker_name: "moor-api-data" },
    project: "api",
  });
  expect(requests.filter((request) => request.startsWith("DELETE"))).toEqual([
    "DELETE /api/projects/8/volumes/3",
    "DELETE /api/projects/8/volumes/3",
  ]);
});

test("file list shows how each file is sourced but never its contents", async () => {
  const human = await run(["file", "list", "api"]);
  expect(human.exitCode).toBe(0);
  expect(human.stdout).toBe(
    "/etc/app/token\t0600\tenv:TOKEN\n/etc/app/config.json\t0644\tinline\n",
  );
  const json = await run(["file", "list", "api", "--json"]);
  expect(json.exitCode).toBe(0);
  expect(json.stdout).not.toContain("inline-secret-value");
  expect(parseJsonUnknown(json.stdout)).toEqual([
    { id: 4, path: "/etc/app/token", mode: "0600", source: "env", env_ref: "TOKEN" },
    { id: 5, path: "/etc/app/config.json", mode: "0644", source: "inline", env_ref: null },
  ]);
  files = [{ ...config, env_ref: "" }];
  expect((await run(["file", "list", "api"])).stdout).toBe("/etc/app/config.json\t0644\tinline\n");
  files = [];
  expect((await run(["file", "list", "api"])).stdout).toBe("No files on api.\n");
});

test("file remove deletes the file by path and says a running container keeps its copy", async () => {
  const human = await run(["file", "remove", "api", "/etc/app/config.json"]);
  expect(human.exitCode).toBe(0);
  expect(human.stdout).toContain("Removed file /etc/app/config.json from api.");
  expect(human.stdout).toContain("A running container keeps its copy until it is next created.");
  const json = await run(["file", "remove", "api", "/etc/app/token", "--json"]);
  expect(parseJsonRecord(json.stdout)).toEqual({
    ok: true,
    removed: { id: 4, path: "/etc/app/token", mode: "0600", source: "env", env_ref: "TOKEN" },
    project: "api",
  });
  expect(requests.filter((request) => request.startsWith("DELETE"))).toEqual([
    "DELETE /api/projects/8/files/5",
    "DELETE /api/projects/8/files/4",
  ]);
});

test("an unknown volume, file or project is reported without a delete", async () => {
  for (const [args, error] of [
    [["volume", "remove", "api", "cache"], 'Volume "cache" not found on project api'],
    [["file", "remove", "api", "/etc/missing"], 'File "/etc/missing" not found on project api'],
    [["volume", "list", "missing"], 'Project "missing" not found'],
    [["file", "remove", "missing", "/etc/app/token"], 'Project "missing" not found'],
  ] as const) {
    expect(await run([...args, "--json"])).toEqual({
      exitCode: 1,
      stdout: "",
      stderr: `${JSON.stringify({ error })}\n`,
    });
  }
  expect(requests.some((request) => request.startsWith("DELETE"))).toBe(false);
});

test("a refused remove exits 1 with the API error", async () => {
  respondDelete = () => Response.json({ error: "Volume not found" }, { status: 404 });
  expect(await run(["volume", "remove", "api", "data", "--json"])).toEqual({
    exitCode: 1,
    stdout: "",
    stderr: `${JSON.stringify({ error: "Volume not found", status: 404 })}\n`,
  });
  respondDelete = () => Response.json({ error: "database is locked" }, { status: 500 });
  const human = await run(["file", "remove", "api", "/etc/app/token"]);
  expect(human.exitCode).toBe(1);
  expect(human.stdout).toBe("");
  expect(human.stderr).toBe("Error: Failed to remove file /etc/app/token: database is locked\n");
});

test("bad arguments fail before any request", async () => {
  for (const [args, error] of [
    [["volume", "delete", "api", "data"], "Expected list or remove; see --help"],
    [["volume", "remove", "api"], "Volume name is required"],
    [["file", "remove", "api"], "File path is required"],
    [["file", "list", "api", "/etc/x"], "Unexpected argument: /etc/x"],
    [["volume", "list"], "Project is required"],
  ] as const) {
    expect(await run([...args, "--json"])).toEqual({
      exitCode: 1,
      stdout: "",
      stderr: `${JSON.stringify({ error })}\n`,
    });
  }
  const help = await run(["volume", "--help"]);
  expect(help.exitCode).toBe(0);
  expect(help.stdout).toContain("The Docker volume and its data\nare kept.");
  expect((await run(["file", "remove", "--help"])).stdout).toContain("never its contents");
  expect(requests).toEqual([]);
});
