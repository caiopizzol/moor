import { parseJsonUnknown } from "../test-json";
import { afterEach, describe, expect, test } from "bun:test";
import { logsCommand, parseLogsArgs } from "./logs";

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

function captureOutput() {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    output: {
      stdout: (text: string) => stdout.push(text),
      stderr: (text: string) => stderr.push(text),
    },
  };
}

function configureClient(
  response: (url: URL) => Response,
): Array<{ path: string; authorization: string | null }> {
  process.env.MOOR_URL = "https://moor.test";
  process.env.MOOR_API_KEY = "test-key";
  const requests: Array<{ path: string; authorization: string | null }> = [];
  Object.assign(globalThis, {
    fetch: async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
      requests.push({
        path: `${url.pathname}${url.search}`,
        authorization: new Headers(init?.headers).get("Authorization"),
      });
      return response(url);
    },
  });
  return requests;
}

describe("logs command", () => {
  test("parses finite JSON arguments and rejects unsupported JSON follow mode", () => {
    expect(parseLogsArgs(["api", "-n", "25", "--json"])).toEqual({
      project: "api",
      follow: false,
      tail: 25,
      json: true,
    });
    expect(parseLogsArgs(["api", "--follow", "--json"]).error).toBe(
      "--json cannot be used with --follow",
    );
    expect(parseLogsArgs(["api", "--lines", "0", "--json"]).error).toBe(
      "--lines must be a positive integer",
    );
    expect(parseLogsArgs(["api", "-n", "-1", "--json"]).error).toBe(
      "-n must be a positive integer",
    );
    expect(parseLogsArgs(["api", "-n", "--json"]).error).toBe("-n requires a value");
  });

  test("emits one JSON response and uses shared exact-name selector semantics", async () => {
    const requests = configureClient((url) => {
      if (url.pathname === "/api/projects") {
        return Response.json([
          { id: 7, name: "api" },
          { id: 8, name: "7" },
        ]);
      }
      return Response.json({ logs: "ready\n", lastTimestamp: 42, state: "ok" });
    });
    const capture = captureOutput();

    const exitCode = await logsCommand(["7", "-n", "25", "--json"], capture.output);

    expect(exitCode).toBe(0);
    expect(capture.stdout).toEqual(['{"logs":"ready\\n","lastTimestamp":42,"state":"ok"}\n']);
    expect(capture.stderr).toEqual([]);
    expect(requests).toEqual([
      { path: "/api/projects", authorization: "Bearer test-key" },
      { path: "/api/projects/8/logs?tail=25", authorization: "Bearer test-key" },
    ]);
  });

  test("preserves raw human log output", async () => {
    configureClient((url) =>
      url.pathname === "/api/projects"
        ? Response.json([{ id: 7, name: "api" }])
        : Response.json({ logs: "ready\n", lastTimestamp: 42, state: "ok" }),
    );
    const capture = captureOutput();

    const exitCode = await logsCommand(["api"], capture.output);

    expect(exitCode).toBe(0);
    expect(capture.stdout).toEqual(["ready\n"]);
    expect(capture.stderr).toEqual([]);
  });

  test("preserves structured API failures on JSON stderr", async () => {
    configureClient((url) =>
      url.pathname === "/api/projects"
        ? Response.json([{ id: 7, name: "api" }])
        : Response.json(
            { logs: "", lastTimestamp: 0, state: "docker_error", error: "daemon unavailable" },
            { status: 502 },
          ),
    );
    const capture = captureOutput();

    const exitCode = await logsCommand(["api", "--json"], capture.output);

    expect(exitCode).toBe(1);
    expect(capture.stdout).toEqual([]);
    expect(parseJsonUnknown(capture.stderr.join(""))).toEqual({
      logs: "",
      lastTimestamp: 0,
      state: "docker_error",
      error: "daemon unavailable",
      status: 502,
    });
  });

  test("returns a structured nonzero error when the project is not found", async () => {
    configureClient(() => Response.json([{ id: 7, name: "api" }]));
    const capture = captureOutput();

    const exitCode = await logsCommand(["missing", "--json"], capture.output);

    expect(exitCode).toBe(1);
    expect(capture.stdout).toEqual([]);
    expect(capture.stderr).toEqual(['{"error":"Project \\"missing\\" not found"}\n']);
  });

  test("rejects JSON follow mode before making a request", async () => {
    const requests = configureClient(() => Response.json([]));
    const capture = captureOutput();

    const exitCode = await logsCommand(["api", "--json", "--follow"], capture.output);

    expect(exitCode).toBe(1);
    expect(requests).toEqual([]);
    expect(capture.stdout).toEqual([]);
    expect(capture.stderr).toEqual(['{"error":"--json cannot be used with --follow"}\n']);
  });

  test("follow advances the cursor and exits nonzero on a malformed poll payload", async () => {
    for (const malformed of [
      Response.json({ logs: 42, lastTimestamp: 60 }),
      Response.json({ logs: "again\n" }),
      Response.json({ logs: "again\n", lastTimestamp: "60" }),
      Response.json(null),
      new Response("not JSON"),
    ]) {
      const polls = [
        Response.json({ logs: "", lastTimestamp: 42, state: "ok" }),
        Response.json({ logs: "next\n", lastTimestamp: 50, state: "ok" }),
        malformed,
      ];
      const requests = configureClient((url) => {
        if (url.pathname === "/api/projects") return Response.json([{ id: 7, name: "api" }]);
        if (url.searchParams.has("tail")) {
          return Response.json({ logs: "ready\n", lastTimestamp: 42, state: "ok" });
        }
        const next = polls.shift();
        if (!next) throw new Error("Unexpected extra poll");
        return next;
      });
      const capture = captureOutput();
      const waits: number[] = [];

      const exitCode = await logsCommand(["api", "-f"], {
        ...capture.output,
        wait: async (ms) => {
          if (waits.length >= 3) throw new Error("Unexpected extra poll");
          waits.push(ms);
        },
      });

      expect(exitCode).toBe(1);
      expect(capture.stdout).toEqual(["ready\n", "next\n"]);
      expect(capture.stderr).toHaveLength(1);
      expect(capture.stderr[0]).toStartWith("Error: Invalid logs response");
      expect(waits).toEqual([2000, 2000, 2000]);
      expect(requests.map((request) => request.path)).toEqual([
        "/api/projects",
        "/api/projects/7/logs?tail=100",
        "/api/projects/7/logs?since=42",
        "/api/projects/7/logs?since=42",
        "/api/projects/7/logs?since=50",
      ]);
    }
  });

  test("follow retries server errors and exits on client errors", async () => {
    const polls = [
      Response.json({ error: "busy" }, { status: 503 }),
      Response.json({ logs: "next\n", lastTimestamp: 50, state: "ok" }),
      Response.json({ error: "Not found" }, { status: 404 }),
    ];
    const requests = configureClient((url) => {
      if (url.pathname === "/api/projects") return Response.json([{ id: 7, name: "api" }]);
      if (url.searchParams.has("tail")) {
        return Response.json({ logs: "ready\n", lastTimestamp: 42, state: "ok" });
      }
      const next = polls.shift();
      if (!next) throw new Error("Unexpected extra poll");
      return next;
    });
    const capture = captureOutput();
    const waits: number[] = [];

    const exitCode = await logsCommand(["api", "-f"], {
      ...capture.output,
      wait: async (ms) => {
        if (waits.length >= 3) throw new Error("Unexpected extra poll");
        waits.push(ms);
      },
    });

    expect(exitCode).toBe(1);
    expect(capture.stdout).toEqual(["ready\n", "next\n"]);
    expect(capture.stderr).toEqual(["Error: Failed to get logs: Not found\n"]);
    expect(requests.map((request) => request.path)).toEqual([
      "/api/projects",
      "/api/projects/7/logs?tail=100",
      "/api/projects/7/logs?since=42",
      "/api/projects/7/logs?since=42",
      "/api/projects/7/logs?since=50",
    ]);
  });

  test("human logs reject a malformed initial payload", async () => {
    for (const body of [{ logs: 42 }, null, { logs: "ready\n", lastTimestamp: -1 }]) {
      configureClient((url) =>
        url.pathname === "/api/projects"
          ? Response.json([{ id: 7, name: "api" }])
          : Response.json(body),
      );
      const capture = captureOutput();

      const exitCode = await logsCommand(["api"], capture.output);

      expect(exitCode).toBe(1);
      expect(capture.stdout).toEqual([]);
      expect(capture.stderr).toEqual(["Error: Invalid logs response\n"]);
    }
  });

  test("keeps missing client configuration machine-readable", async () => {
    delete process.env.MOOR_URL;
    process.env.MOOR_API_KEY = "test-key";
    const capture = captureOutput();

    const exitCode = await logsCommand(["api", "--json"], capture.output);

    expect(exitCode).toBe(1);
    expect(capture.stdout).toEqual([]);
    expect(capture.stderr).toEqual(['{"error":"MOOR_URL is not set"}\n']);
  });
});
