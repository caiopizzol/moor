process.env.MOOR_DB_PATH = ":memory:";

import { beforeEach, describe, expect, test } from "bun:test";
import type { ContainerState, InspectResult } from "./status-reconciler";

const { default: db, requireRow } = await import("./db");
const { waitForStartup } = await import("./startup-check");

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

  test("an unreachable Docker does not turn a started container into a failure", async () => {
    const { result } = await watch(() => ({ ok: false, kind: "error", message: "timeout" }));
    expect(result).toEqual({ ok: true });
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
