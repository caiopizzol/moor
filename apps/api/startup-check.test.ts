process.env.MOOR_DB_PATH = ":memory:";

import { beforeEach, describe, expect, test } from "bun:test";
import type { ContainerState, InspectResult } from "./status-reconciler";

const { default: db, requireRow } = await import("./db");
const { waitForStartup } = await import("./startup-check");
const { readContainerState } = await import("./status-reconciler");

const START = Date.parse("2026-12-22T09:00:00Z");
let projectId = 0;

beforeEach(() => {
  db.query("DELETE FROM projects").run();
  projectId = requireRow(
    db
      .query<{ id: number }, []>(
        "INSERT INTO projects (name, status, container_id) VALUES ('app', 'running', 'C') RETURNING id",
      )
      .get(),
  ).id;
});

async function watch(inspectAt: (elapsedMs: number) => InspectResult) {
  let elapsedMs = 0;
  const result = await waitForStartup(projectId, "C", async () => inspectAt(elapsedMs), {
    now: () => START + elapsedMs,
    sleep: async (ms) => {
      elapsedMs += ms;
    },
  });
  return { result, elapsedMs };
}

function container(state: ContainerState): InspectResult {
  return { ok: true, state };
}

function upSince(elapsedMs: number, restartCount: number): InspectResult {
  const StartedAt = new Date(START + elapsedMs).toISOString();
  return container({ Running: true, RestartCount: restartCount, StartedAt });
}

function liveStatus() {
  return db.query("SELECT live_status FROM projects WHERE id = ?").get(projectId);
}

describe("waitForStartup", () => {
  test("an app that stays up passes after five seconds", async () => {
    const { result, elapsedMs } = await watch(() => upSince(0, 0));
    expect(result).toEqual({ ok: true });
    expect(elapsedMs).toBe(5_000);
    expect(liveStatus()).toEqual({ live_status: "running" });
  });

  test("a crash loop fails with the app's exit code, even when last seen briefly up", async () => {
    const { result, elapsedMs } = await watch((elapsed) =>
      elapsed % 2_000 < 1_000
        ? upSince(elapsed, Math.floor(elapsed / 2_000))
        : container({ Running: true, Restarting: true, ExitCode: 7 }),
    );
    expect(result.ok).toBe(false);
    expect(result).toHaveProperty("message", expect.stringContaining("exited with code 7"));
    expect(elapsedMs).toBe(15_000);
    expect(liveStatus()).toEqual({ live_status: "restarting" });
  });

  test("an app that recovers after one crash passes", async () => {
    const { result } = await watch((elapsed) =>
      elapsed < 1_000
        ? container({ Running: true, Restarting: true, ExitCode: 1 })
        : upSince(1_000, 1),
    );
    expect(result).toEqual({ ok: true });
  });

  test("an app that crashes late still gets five seconds to prove it recovered", async () => {
    const { result, elapsedMs } = await watch((elapsed) => {
      if (elapsed < 4_750) return upSince(0, 0);
      if (elapsed < 5_250) {
        return container({ Running: true, Restarting: true, ExitCode: 1, RestartCount: 1 });
      }
      return upSince(5_250, 1);
    });
    expect(result).toEqual({ ok: true });
    expect(elapsedMs).toBe(10_250);
  });

  test("a restart that falls between two checks starts the five seconds again", async () => {
    const { result, elapsedMs } = await watch((elapsed) =>
      elapsed < 3_000 ? upSince(0, 0) : upSince(3_000, 1),
    );
    expect(result).toEqual({ ok: true });
    expect(elapsedMs).toBe(8_000);
  });

  test("a crash with no restart policy fails immediately", async () => {
    const { result, elapsedMs } = await watch(() => container({ Running: false, ExitCode: 3 }));
    expect(result).toHaveProperty("message", expect.stringContaining("exited with code 3"));
    expect(elapsedMs).toBe(0);
  });

  test("a one-off job that finishes cleanly passes", async () => {
    const { result } = await watch(() => container({ Running: false, ExitCode: 0 }));
    expect(result).toEqual({ ok: true });
  });

  test("an unreachable Docker reports unverified startup without inventing a crash", async () => {
    const { result, elapsedMs } = await watch(() => ({
      ok: false,
      kind: "error",
      message: "timeout",
    }));
    expect(result).toEqual({
      ok: false,
      message: "Startup verification timed out. Docker inspection failed: timeout",
    });
    expect(elapsedMs).toBe(15_000);
    expect(liveStatus()).toEqual({ live_status: null });
  });

  test("one failed inspect does not hide a crash", async () => {
    const { result } = await watch((elapsed) =>
      elapsed === 0
        ? { ok: false, kind: "error", message: "timeout" }
        : container({ Running: false, ExitCode: 3 }),
    );
    expect(result).toHaveProperty("message", expect.stringContaining("exited with code 3"));
  });

  test("an app that never restarted passes when Docker only answers near the deadline", async () => {
    const { result } = await watch((elapsed) =>
      elapsed < 12_000 ? { ok: false, kind: "error", message: "timeout" } : upSince(0, 0),
    );
    expect(result).toEqual({ ok: true });
  });

  test("a container removed during the check fails and is recorded as missing", async () => {
    const { result } = await watch(() => ({ ok: false, kind: "missing" }));
    expect(result).toHaveProperty("message", expect.stringContaining("was removed"));
    expect(liveStatus()).toEqual({ live_status: "missing" });
  });

  test("a crash seen before Docker became unreachable still fails the deploy", async () => {
    const { result } = await watch((elapsed) =>
      elapsed < 1_000
        ? container({ Running: true, Restarting: true, ExitCode: 7 })
        : { ok: false, kind: "error", message: "timeout" },
    );
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).toContain("exited with code 7");
  });

  test("a recovered app is shown as running as soon as its deploy succeeds", async () => {
    const { result } = await watch((elapsed) =>
      elapsed < 1_000
        ? container({ Running: true, Restarting: true, ExitCode: 1 })
        : upSince(1_000, 1),
    );
    expect(result).toEqual({ ok: true });
    expect(liveStatus()).toEqual({ live_status: "running" });
  });
});

describe("Docker health checks", () => {
  function checked(status: string, observed: Partial<ContainerState> = {}): InspectResult {
    const state = readContainerState(
      { Running: true, ...observed, Health: { Status: status } },
      observed.RestartCount ?? 0,
      {
        StartPeriod: 60_000_000_000,
        Interval: 1_000_000_000,
        Timeout: 1_000_000_000,
        Retries: 2,
      },
    );
    if (!state) throw new Error("Missing container state");
    return container(state);
  }

  function startedAt(elapsedMs: number): string {
    return new Date(START + elapsedMs).toISOString();
  }

  test("a running but unhealthy container fails deployment", async () => {
    const { result } = await watch(() => checked("unhealthy"));
    expect(result.ok).toBe(false);
    expect(result).toHaveProperty("message", expect.stringContaining("unhealthy"));
  });

  test("waits through the configured start period for a healthy result", async () => {
    const { result, elapsedMs } = await watch((ms) =>
      checked(ms < 60_000 ? "starting" : "healthy"),
    );
    expect(result.ok).toBe(true);
    expect(elapsedMs).toBe(60_000);
  });

  test("a health check stuck in starting times out as unverified", async () => {
    const { result, elapsedMs } = await watch(() => checked("starting"));
    expect(result.ok).toBe(false);
    expect(result).toHaveProperty("message", expect.stringContaining("timed out"));
    expect(elapsedMs).toBeGreaterThanOrEqual(64_000);
  });

  test("a crash loop fails without waiting for the health check's start period", async () => {
    const { result, elapsedMs } = await watch((elapsed) =>
      elapsed % 2_000 < 1_000
        ? checked("starting", {
            RestartCount: Math.floor(elapsed / 2_000),
            StartedAt: startedAt(elapsed - (elapsed % 2_000)),
          })
        : checked("unhealthy", { Restarting: true, ExitCode: 7 }),
    );
    expect(result).toHaveProperty("message", expect.stringContaining("exited with code 7"));
    expect(elapsedMs).toBeLessThan(20_000);
  });

  test("a restart renews the start period, as Docker does", async () => {
    const { result, elapsedMs } = await watch((elapsed) => {
      if (elapsed < 30_000) return checked("starting", { StartedAt: startedAt(0) });
      if (elapsed < 30_250) return checked("starting", { Restarting: true, ExitCode: 1 });
      return checked(elapsed < 88_000 ? "starting" : "healthy", {
        RestartCount: 1,
        StartedAt: startedAt(30_250),
      });
    });
    expect(result).toEqual({ ok: true });
    expect(elapsedMs).toBe(88_000);
  });

  test("a healthy app passes when Docker only answers near the deadline", async () => {
    const { result } = await watch((elapsed) => {
      if (elapsed < 12_000) return { ok: false, kind: "error", message: "timeout" };
      const state = readContainerState(
        { Running: true, StartedAt: startedAt(0), Health: { Status: "healthy" } },
        0,
        { Interval: 1_000_000_000, Timeout: 1_000_000_000, Retries: 1 },
      );
      if (!state) throw new Error("Missing container state");
      return container(state);
    });
    expect(result).toEqual({ ok: true });
  });
});
