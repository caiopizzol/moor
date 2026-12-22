import { afterEach, describe, expect, test } from "bun:test";
import { historyCommand, parseHistoryArgs } from "./history";

describe("parseHistoryArgs", () => {
  test("project then flag", () => {
    expect(parseHistoryArgs(["fipe-pg", "--hours", "1"])).toEqual({ project: "fipe-pg", hours: 1 });
  });

  test("flag then project (regression: was mis-parsed as project '1')", () => {
    expect(parseHistoryArgs(["--hours", "1", "fipe-pg"])).toEqual({ project: "fipe-pg", hours: 1 });
  });

  test("--hours=N form", () => {
    expect(parseHistoryArgs(["--hours=6", "fipe-pg"])).toEqual({ project: "fipe-pg", hours: 6 });
  });

  test("default hours is 24 when omitted", () => {
    expect(parseHistoryArgs(["fipe-pg"])).toEqual({ project: "fipe-pg", hours: 24 });
  });

  test("missing project → error, no project", () => {
    const r = parseHistoryArgs(["--hours", "1"]);
    expect(r.project).toBeUndefined();
    expect(r.error).toBeTruthy();
  });

  test("invalid hours → error", () => {
    expect(parseHistoryArgs(["fipe-pg", "--hours", "0"]).error).toBeTruthy();
    expect(parseHistoryArgs(["fipe-pg", "--hours", "-3"]).error).toBeTruthy();
    expect(parseHistoryArgs(["fipe-pg", "--hours", "abc"]).error).toBeTruthy();
    expect(parseHistoryArgs(["fipe-pg", "--hours"]).error).toBeTruthy();
  });
});

describe("historyCommand", () => {
  const originalFetch = globalThis.fetch;
  const originalMoorUrl = process.env.MOOR_URL;
  const originalMoorApiKey = process.env.MOOR_API_KEY;

  afterEach(() => {
    Object.assign(globalThis, { fetch: originalFetch });
    if (originalMoorUrl === undefined) delete process.env.MOOR_URL;
    else process.env.MOOR_URL = originalMoorUrl;
    if (originalMoorApiKey === undefined) delete process.env.MOOR_API_KEY;
    else process.env.MOOR_API_KEY = originalMoorApiKey;
  });

  test("shows the exit code of a crash", async () => {
    process.env.MOOR_URL = "https://moor.test";
    process.env.MOOR_API_KEY = "test-key";
    const died = { occurred_at_ms: 1, source: "docker_event", action: "die", exit_code: 137 };
    const history = {
      from_ms: 0,
      to_ms: 3_600_000,
      events: [died, { ...died, action: "start", exit_code: null }],
      summary: {
        sample_count: 1,
        running_sample_count: 1,
        cpu_percent_avg: null,
        cpu_percent_max: null,
        mem_bytes_max: null,
        net_rx_bytes_total: 0,
        net_tx_bytes_total: 0,
        event_counts: { die: 1, start: 1 },
        has_gap: false,
      },
    };
    Object.assign(globalThis, {
      fetch: async (input: string | URL | Request) => {
        const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
        return Response.json(url.pathname === "/api/projects" ? [{ id: 7, name: "api" }] : history);
      },
    });
    const stdout: string[] = [];

    const exitCode = await historyCommand(["api"], {
      stdout: (text) => stdout.push(text),
      stderr: () => {},
    });

    expect(exitCode).toBe(0);
    expect(stdout.join("")).toContain("die (exit 137)  (docker_event)");
    expect(stdout.join("")).toContain("start  (docker_event)");
  });

  test("rejects non-finite metrics instead of rendering them", async () => {
    process.env.MOOR_URL = "https://moor.test";
    process.env.MOOR_API_KEY = "test-key";
    const history =
      '{"from_ms":0,"to_ms":3600000,"events":[],"summary":{"sample_count":1,' +
      '"running_sample_count":1,"cpu_percent_avg":1,"cpu_percent_max":1e999,' +
      '"mem_bytes_max":null,"net_rx_bytes_total":0,"net_tx_bytes_total":0,' +
      '"event_counts":{},"has_gap":false}}';
    Object.assign(globalThis, {
      fetch: async (input: string | URL | Request) => {
        const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
        if (url.pathname === "/api/projects") return Response.json([{ id: 7, name: "api" }]);
        return new Response(history, { headers: { "Content-Type": "application/json" } });
      },
    });
    const stdout: string[] = [];
    const stderr: string[] = [];

    const exitCode = await historyCommand(["api"], {
      stdout: (text) => stdout.push(text),
      stderr: (text) => stderr.push(text),
    });

    expect(exitCode).toBe(1);
    expect(stdout).toEqual([]);
    expect(stderr).toEqual(["Error: Invalid history response\n"]);
  });
});
