import { parseJsonUnknown } from "../test-json";
import { afterEach, describe, expect, test } from "bun:test";
import { envCommand, parseEnvListArgs, parseEnvSetArgs } from "./env";

const originalFetch = globalThis.fetch;
const originalMoorUrl = process.env.MOOR_URL;
const originalMoorApiKey = process.env.MOOR_API_KEY;

afterEach(() => {
  Object.assign(globalThis, { fetch: originalFetch });
  restoreEnv("MOOR_URL", originalMoorUrl);
  restoreEnv("MOOR_API_KEY", originalMoorApiKey);
});

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function configureClientEnv(): void {
  process.env.MOOR_URL = "https://moor.test";
  process.env.MOOR_API_KEY = "test-key";
}

function captureOutput(readText: (path: string) => Promise<string> = async () => "") {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    output: {
      stdout: (text: string) => stdout.push(text),
      stderr: (text: string) => stderr.push(text),
      readText,
    },
  };
}

describe("env list command", () => {
  test("parses JSON mode and rejects unknown or extra arguments", () => {
    expect(parseEnvListArgs(["app", "--json"])).toEqual({
      project: "app",
      json: true,
      showValues: false,
    });
    expect(parseEnvListArgs(["--show-values", "app"]).showValues).toBe(true);
    expect(parseEnvListArgs(["app", "extra", "--json"]).error).toBe("Unexpected argument: extra");
    expect(parseEnvListArgs(["app", "--unknown"]).error).toBe("Unknown option: --unknown");
  });

  test("shows subcommand help without making a request", async () => {
    configureClientEnv();
    let fetchCalled = false;
    Object.assign(globalThis, {
      fetch: async (..._args: Parameters<typeof fetch>): Promise<Response> => {
        fetchCalled = true;
        return Response.json([]);
      },
    });
    const capture = captureOutput();

    const exitCode = await envCommand(["list", "--help"], capture.output);

    expect(exitCode).toBe(0);
    expect(fetchCalled).toBe(false);
    expect(capture.stdout.join("")).toContain("--show-values");
    expect(capture.stderr).toEqual([]);
  });

  test("rejects extra arguments before making a request", async () => {
    configureClientEnv();
    let fetchCalled = false;
    Object.assign(globalThis, {
      fetch: async (..._args: Parameters<typeof fetch>): Promise<Response> => {
        fetchCalled = true;
        return Response.json([]);
      },
    });
    const capture = captureOutput();

    const exitCode = await envCommand(["list", "app", "extra", "--json"], capture.output);

    expect(exitCode).toBe(1);
    expect(fetchCalled).toBe(false);
    expect(capture.stdout).toEqual([]);
    expect(capture.stderr).toEqual(['{"error":"Unexpected argument: extra"}\n']);
  });

  test("hides values in both outputs unless they are requested", async () => {
    configureClientEnv();
    const variables = [
      { id: 1, project_id: 7, key: "A", value: "1" },
      { id: 2, project_id: 7, key: "TOKEN", value: "secret" },
    ];
    Object.assign(globalThis, {
      fetch: async (input: string | URL | Request): Promise<Response> => {
        const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
        return url.pathname === "/api/projects"
          ? Response.json([{ id: 7, name: "app", status: "running" }])
          : Response.json(variables);
      },
    });
    async function list(...flags: string[]) {
      const capture = captureOutput();
      expect(await envCommand(["list", "app", ...flags], capture.output)).toBe(0);
      return { stdout: capture.stdout.join(""), stderr: capture.stderr.join("") };
    }

    const human = await list();
    expect(human.stdout).toBe("A\nTOKEN\n");
    expect(human.stderr).toContain("--show-values");
    expect(human.stderr).not.toContain("secret");
    expect(parseJsonUnknown((await list("--json")).stdout)).toEqual([
      { key: "A", configured: true },
      { key: "TOKEN", configured: true },
    ]);
    expect(await list("--show-values")).toEqual({ stdout: "A=1\nTOKEN=secret\n", stderr: "" });
    expect(parseJsonUnknown((await list("--json", "--show-values")).stdout)).toEqual(variables);
  });

  test("never prints a value from a malformed response", async () => {
    configureClientEnv();
    for (const body of [
      '[{"key":"TOKEN","value": private_fixture}]',
      '[{"key":"TOKEN","value":["private_fixture"]}]',
      '{"TOKEN":"private_fixture"}',
    ]) {
      Object.assign(globalThis, {
        fetch: async (input: string | URL | Request): Promise<Response> => {
          const url = new URL(
            typeof input === "string" || input instanceof URL ? input : input.url,
          );
          return url.pathname === "/api/projects"
            ? Response.json([{ id: 7, name: "app", status: "running" }])
            : new Response(body);
        },
      });
      for (const flags of [[], ["--json"]]) {
        const capture = captureOutput();
        expect(await envCommand(["list", "app", ...flags], capture.output)).toBe(1);
        expect(capture.stdout).toEqual([]);
        expect(capture.stderr.join("")).toContain("nvalid");
        expect(capture.stderr.join("")).not.toContain("private_fixture");
      }
    }
  });

  test("human env list and set reject malformed success payloads", async () => {
    configureClientEnv();
    for (const [args, body] of [
      [["list", "app"], { rows: [] }],
      [["list", "app"], [{ key: "A", value: 1 }]],
      [["set", "app", "A=1"], { updated_keys: "A", restarted: false }],
      [["set", "app", "A=1"], { updated_keys: ["A"] }],
    ] satisfies Array<[string[], unknown]>) {
      Object.assign(globalThis, {
        fetch: async (input: string | URL | Request): Promise<Response> => {
          const url = new URL(
            typeof input === "string" || input instanceof URL ? input : input.url,
          );
          return url.pathname === "/api/projects"
            ? Response.json([{ id: 7, name: "app", status: "running" }])
            : Response.json(body);
        },
      });
      const capture = captureOutput();

      expect(await envCommand(args, capture.output)).toBe(1);
      expect(capture.stdout).toEqual([]);
      expect(capture.stderr).toEqual(["Error: Invalid environment variables response\n"]);
    }
  });

  test("emits an empty JSON array instead of human prose", async () => {
    configureClientEnv();
    Object.assign(globalThis, {
      fetch: async (input: string | URL | Request): Promise<Response> => {
        const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
        return url.pathname === "/api/projects"
          ? Response.json([{ id: 7, name: "app", status: "running" }])
          : Response.json([]);
      },
    });
    const capture = captureOutput();

    const exitCode = await envCommand(["list", "app", "--json"], capture.output);

    expect(exitCode).toBe(0);
    expect(capture.stdout).toEqual(["[]\n"]);
    expect(capture.stderr).toEqual([]);
  });

  test("returns a structured nonzero error when listing variables fails", async () => {
    configureClientEnv();
    Object.assign(globalThis, {
      fetch: async (input: string | URL | Request): Promise<Response> => {
        const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
        if (url.pathname === "/api/projects") {
          return Response.json([{ id: 7, name: "app", status: "running" }]);
        }
        return Response.json(
          { error: "Docker unavailable", code: "docker_unavailable" },
          { status: 503 },
        );
      },
    });
    const capture = captureOutput();

    const exitCode = await envCommand(["list", "app", "--json"], capture.output);

    expect(exitCode).toBe(1);
    expect(capture.stdout).toEqual([]);
    expect(parseJsonUnknown(capture.stderr.join(""))).toEqual({
      error: "Docker unavailable",
      code: "docker_unavailable",
      status: 503,
    });
  });
});

describe("env set command", () => {
  test("keeps human KEY=VALUE input separate from JSON file input", () => {
    expect(parseEnvSetArgs(["app", "A=1", "TOKEN=a=b"])).toEqual({
      project: "app",
      vars: { A: "1", TOKEN: "a=b" },
      envFile: undefined,
      json: false,
    });
    expect(parseEnvSetArgs(["app", "--env-file", "-", "--json"])).toEqual({
      project: "app",
      vars: {},
      envFile: "-",
      json: true,
    });
    expect(parseEnvSetArgs(["app", "TOKEN=secret", "--json"]).error).toBe(
      "--json requires --env-file so values stay out of argv",
    );
    expect(parseEnvSetArgs(["app", "A=1", "--env-file", "-"]).error).toBe(
      "Use either --env-file or KEY=VALUE arguments, not both",
    );
    const prototypeKey = parseEnvSetArgs(["app", "__proto__=secret"]);
    expect(Object.hasOwn(prototypeKey.vars ?? {}, "__proto__")).toBe(true);
    expect(JSON.stringify(prototypeKey.vars)).toBe('{"__proto__":"secret"}');
  });

  test("preserves human KEY=VALUE syntax while using one mutation request", async () => {
    configureClientEnv();
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    Object.assign(globalThis, {
      fetch: async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
        const method = init?.method ?? "GET";
        const body = typeof init?.body === "string" ? parseJsonUnknown(init.body) : undefined;
        calls.push(
          body === undefined
            ? { method, path: url.pathname }
            : { method, path: url.pathname, body },
        );

        if (method === "GET" && url.pathname === "/api/projects") {
          return Response.json([{ id: 7, name: "app", status: "running" }]);
        }
        if (method === "POST" && url.pathname === "/api/projects/7/envs") {
          return Response.json({ updated_keys: ["B"], restarted: true });
        }
        throw new Error(`Unexpected request: ${method} ${url.pathname}`);
      },
    });
    const capture = captureOutput();

    const exitCode = await envCommand(["set", "app", "B=2"], capture.output);

    expect(exitCode).toBe(0);
    expect(calls).toEqual([
      { method: "GET", path: "/api/projects" },
      { method: "POST", path: "/api/projects/7/envs", body: { vars: { B: "2" } } },
    ]);
    expect(capture.stdout).toEqual(["Set B\n", "app restarted.\n"]);
    expect(capture.stderr).toEqual([]);
  });

  test("reads JSON values outside argv and emits one JSON document", async () => {
    configureClientEnv();
    const calls: Array<{ path: string; body?: unknown }> = [];
    Object.assign(globalThis, {
      fetch: async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
        const body = typeof init?.body === "string" ? parseJsonUnknown(init.body) : undefined;
        calls.push(body === undefined ? { path: url.pathname } : { path: url.pathname, body });
        if (url.pathname === "/api/projects") {
          return Response.json([{ id: 7, name: "app", status: "stopped" }]);
        }
        return Response.json({ updated_keys: ["TOKEN"], restarted: false });
      },
    });
    const readPaths: string[] = [];
    const capture = captureOutput(async (path) => {
      readPaths.push(path);
      return '{"TOKEN":"secret-value"}';
    });

    const exitCode = await envCommand(["set", "app", "--env-file", "-", "--json"], capture.output);

    expect(exitCode).toBe(0);
    expect(readPaths).toEqual(["-"]);
    expect(calls).toEqual([
      { path: "/api/projects" },
      { path: "/api/projects/7/envs", body: { vars: { TOKEN: "secret-value" } } },
    ]);
    expect(capture.stdout).toEqual(['{"updated_keys":["TOKEN"],"restarted":false}\n']);
    expect(capture.stderr).toEqual([]);
  });

  test("preserves partial-success fields in JSON errors", async () => {
    configureClientEnv();
    Object.assign(globalThis, {
      fetch: async (input: string | URL | Request): Promise<Response> => {
        const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
        if (url.pathname === "/api/projects") {
          return Response.json([{ id: 7, name: "app", status: "running" }]);
        }
        return Response.json(
          {
            error: "Environment variables were updated, but restart failed: daemon unavailable",
            env_updated: true,
            updated_keys: ["TOKEN"],
          },
          { status: 500 },
        );
      },
    });
    const capture = captureOutput(async () => '{"TOKEN":"secret-value"}');

    const exitCode = await envCommand(["set", "app", "--env-file", "-", "--json"], capture.output);

    expect(exitCode).toBe(1);
    expect(capture.stdout).toEqual([]);
    expect(parseJsonUnknown(capture.stderr.join(""))).toEqual({
      error: "Environment variables were updated, but restart failed: daemon unavailable",
      env_updated: true,
      updated_keys: ["TOKEN"],
      status: 500,
    });
  });

  test("does not echo the contents of an unparseable env file", async () => {
    const capture = captureOutput(async () => '{"TOKEN": private_fixture}');

    expect(await envCommand(["set", "app", "--env-file", "-"], capture.output)).toBe(1);
    expect(capture.stderr).toEqual([
      "Error: Failed to read --env-file: expected a JSON object of string values\n",
    ]);
  });

  test("rejects invalid env JSON before resolving the project", async () => {
    configureClientEnv();
    let fetchCalled = false;
    Object.assign(globalThis, {
      fetch: async (..._args: Parameters<typeof fetch>): Promise<Response> => {
        fetchCalled = true;
        return Response.json({});
      },
    });
    const capture = captureOutput(async () => '{"PORT":3000}');

    const exitCode = await envCommand(
      ["set", "app", "--env-file", "env.json", "--json"],
      capture.output,
    );

    expect(exitCode).toBe(1);
    expect(fetchCalled).toBe(false);
    expect(capture.stderr).toEqual([
      '{"error":"Failed to read --env-file: expected every environment value to be a string"}\n',
    ]);
  });
});
