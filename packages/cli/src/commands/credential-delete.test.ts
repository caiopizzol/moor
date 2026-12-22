import { parseJsonRecord } from "../test-json";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";

const SOURCE = "/api/server/source-credentials/6";
const REGISTRY = "/api/server/registry-credentials/3";
const source = { id: 6, hostname: "github.com", label: "work", username: "x", state: "active" };
const registry = { id: 3, hostname: "ghcr.io", username: "bot" };

let server: ReturnType<typeof Bun.serve>;
let respondDelete: () => Response;
let label: string;
const requests: string[] = [];

beforeEach(() => {
  requests.length = 0;
  label = source.label;
  respondDelete = () => new Response(null, { status: 204 });
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      requests.push(`${req.method} ${url.pathname}${url.search}`);
      if (url.pathname !== SOURCE && url.pathname !== REGISTRY)
        return Response.json({ error: "not found" }, { status: 404 });
      if (req.method === "GET")
        return Response.json(url.pathname === SOURCE ? { ...source, label } : registry);
      return respondDelete();
    },
  });
});
afterEach(async () => {
  await server.stop(true);
});

async function run(args: string[]) {
  const child = Bun.spawn({
    cmd: [process.execPath, join(import.meta.dir, "../index.ts"), "credential", ...args],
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

test("a confirmation that does not match the stored row sends no delete", async () => {
  for (const [args, field, actual] of [
    [["source", "delete", "6", "--confirm", "github.com"], "label", "work"],
    [["registry", "delete", "3", "--confirm", "docker.io"], "hostname", "ghcr.io"],
  ] as const) {
    const result = await run([...args]);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(`does not match the credential's ${field} "${actual}"`);
    expect(result.stderr).toContain("Nothing was deleted");
  }
  expect(requests).toEqual([`GET ${SOURCE}`, `GET ${REGISTRY}`]);
});

test("bad IDs and a missing confirmation fail before any request", async () => {
  for (const [args, error] of [
    [["source", "delete", "6"], "--confirm <label> is required"],
    [["registry", "delete", "3"], "--confirm <hostname> is required"],
    [["source", "delete", "--confirm", "work"], "Credential ID is required"],
    [["source", "delete", "0", "--confirm", "work"], "Credential ID must be a positive integer"],
    [
      ["registry", "delete", "3x", "--confirm", "ghcr.io"],
      "Credential ID must be a positive integer",
    ],
  ] as const) {
    expect(await run([...args, "--json"])).toEqual({
      exitCode: 1,
      stdout: "",
      stderr: `${JSON.stringify({ error })}\n`,
    });
  }
  expect(requests).toEqual([]);
});

test("source delete sends the confirmed label and reports what it deleted", async () => {
  expect(await run(["source", "delete", "6", "--confirm", "work"])).toEqual({
    exitCode: 0,
    stdout: "Deleted source credential github.com/work (id=6).\n",
    stderr: "",
  });
  const json = await run(["source", "delete", "6", "--confirm", "work", "--json"]);
  expect(json.exitCode).toBe(0);
  expect(parseJsonRecord(json.stdout)).toEqual({
    deleted: { id: 6, hostname: "github.com", label: "work" },
  });
  expect(requests).toEqual([
    `GET ${SOURCE}`,
    `DELETE ${SOURCE}?confirm_label=work`,
    `GET ${SOURCE}`,
    `DELETE ${SOURCE}?confirm_label=work`,
  ]);
});

test("a label that starts with dashes can be confirmed with an equals sign", async () => {
  label = "--prod";
  const spaced = await run(["source", "delete", "6", "--confirm", "--prod"]);
  expect(spaced.exitCode).toBe(1);
  expect(spaced.stderr).toContain("--confirm requires a value; write --confirm=<value>");
  expect(requests).toEqual([]);
  expect((await run(["source", "delete", "6", "--confirm=--prod"])).exitCode).toBe(0);
  expect(requests).toEqual([`GET ${SOURCE}`, `DELETE ${SOURCE}?confirm_label=--prod`]);
});

test("registry delete says pulls from that host become anonymous", async () => {
  const human = await run(["registry", "delete", "3", "--confirm", "ghcr.io"]);
  expect(human.exitCode).toBe(0);
  expect(human.stdout).toContain("Deleted registry credential for ghcr.io (id=3).");
  expect(human.stdout).toContain("Pulls from ghcr.io are now anonymous.");
  const json = await run(["registry", "delete", "3", "--json", "--confirm", "ghcr.io"]);
  expect(parseJsonRecord(json.stdout)).toEqual({ deleted: { id: 3, hostname: "ghcr.io" } });
  expect(requests).toEqual([
    `GET ${REGISTRY}`,
    `DELETE ${REGISTRY}`,
    `GET ${REGISTRY}`,
    `DELETE ${REGISTRY}`,
  ]);
});

test("an unknown credential is reported without a delete", async () => {
  const human = await run(["source", "delete", "99", "--confirm", "work"]);
  expect(human).toEqual({
    exitCode: 1,
    stdout: "",
    stderr: "Error: Source credential 99 not found\n",
  });
  expect(await run(["registry", "delete", "99", "--confirm", "x", "--json"])).toEqual({
    exitCode: 1,
    stdout: "",
    stderr: `${JSON.stringify({ error: "not found", status: 404 })}\n`,
  });
  expect(requests).toEqual([
    "GET /api/server/source-credentials/99",
    "GET /api/server/registry-credentials/99",
  ]);
});

test("a source credential still in use is refused with the projects that use it", async () => {
  const body = {
    error: "credential_in_use",
    message: "cannot delete: referenced by 2 project(s)",
    projects: ["api", "worker"],
  };
  respondDelete = () => Response.json(body, { status: 409 });
  const human = await run(["source", "delete", "6", "--confirm", "work"]);
  expect(human.exitCode).toBe(1);
  expect(human.stdout).toBe("");
  expect(human.stderr).toBe(
    "Error: Source credential 6 is still used by 2 project(s): api, worker. Nothing was deleted.\n",
  );
  const json = await run(["source", "delete", "6", "--confirm", "work", "--json"]);
  expect(json.exitCode).toBe(1);
  expect(parseJsonRecord(json.stderr)).toEqual({ ...body, status: 409 });
});
