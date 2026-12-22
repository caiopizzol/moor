import { afterEach, expect, test } from "bun:test";
import { startCommand } from "./start";

const original = {
  fetch: globalThis.fetch,
  url: process.env.MOOR_URL,
  key: process.env.MOOR_API_KEY,
};

afterEach(() => {
  Object.assign(globalThis, { fetch: original.fetch });
  for (const [name, value] of [
    ["MOOR_URL", original.url],
    ["MOOR_API_KEY", original.key],
  ] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

async function start(args: string[], response: Response) {
  process.env.MOOR_URL = "https://moor.test";
  process.env.MOOR_API_KEY = "test-key";
  const calls: string[] = [];
  Object.assign(globalThis, {
    fetch: async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      calls.push(`${init?.method ?? "GET"} ${url.pathname}`);
      return url.pathname === "/api/projects" ? Response.json([{ id: 7, name: "app" }]) : response;
    },
  });
  let stdout = "";
  let stderr = "";
  const exitCode = await startCommand(args, {
    stdout: (text) => (stdout += text),
    stderr: (text) => (stderr += text),
  });
  return { calls, exitCode, stdout, stderr };
}

test("starts the named app", async () => {
  const result = await start(["app"], Response.json({ message: "Container started" }));
  expect(result).toMatchObject({ exitCode: 0, stdout: "app started.\n", stderr: "" });
  expect(result.calls).toEqual(["GET /api/projects", "POST /api/projects/7/start"]);
});

test("says when the app was already running", async () => {
  const body = { message: "Container is already running", already_running: true };
  expect((await start(["app"], Response.json(body))).stdout).toBe("app is already running.\n");
  expect(JSON.parse((await start(["app", "--json"], Response.json(body))).stdout)).toEqual(body);
});

test("reports why an app could not start", async () => {
  const result = await start(
    ["app"],
    Response.json({ error: "No image built yet" }, { status: 400 }),
  );
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("No image built yet");
});

test("an unknown app sends no start request", async () => {
  const result = await start(["other"], Response.json({}));
  expect(result.exitCode).toBe(1);
  expect(result.calls).toEqual(["GET /api/projects"]);
});
