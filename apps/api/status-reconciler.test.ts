process.env.MOOR_DB_PATH = ":memory:";

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

const { default: db, requireRow } = await import("./db");
const {
  parseContainerState,
  reconcileOnce,
  recordLiveStop,
  requireLiveContainer,
  liveRequireErrorResponse,
  reconcileProjectStatusAfterInterrupt,
  realInspect,
} = await import("./status-reconciler");

import type { ContainerState, Inspector } from "./status-reconciler";

function responseStatus(response: Response | null): number {
  if (!response) throw new Error("expected error response");
  return response.status;
}

function makeProject(name: string, status: string, containerId: string | null): { id: number } {
  return requireRow(
    db
      .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
        `INSERT INTO projects (name, status, container_id)
       VALUES (?, ?, ?) RETURNING id`,
      )
      .get(name, status, containerId),
  );
}

describe("#71 parseContainerState — pure mapping", () => {
  test("Running:true → live_status='running', exit code null", () => {
    expect(parseContainerState({ Running: true, ExitCode: 0 })).toEqual({
      live_status: "running",
      live_exit_code: null,
    });

    expect(parseContainerState({ Running: true, ExitCode: 137 })).toEqual({
      live_status: "running",
      live_exit_code: null,
    });
  });

  test("a container waiting out Docker's restart backoff is 'restarting', with its last exit code", () => {
    expect(parseContainerState({ Running: true, Restarting: true, ExitCode: 7 })).toEqual({
      live_status: "restarting",
      live_exit_code: 7,
    });
  });

  test("a container Docker restarted seconds ago is still 'restarting', then 'running' once it stays up", () => {
    const state = { Running: true, RestartCount: 7, StartedAt: "2026-12-22T09:04:00Z" };
    const startedAt = Date.parse(state.StartedAt);
    expect(parseContainerState(state, startedAt + 1_000).live_status).toBe("restarting");
    expect(parseContainerState(state, startedAt + 10_000).live_status).toBe("running");
  });

  test("a first start is 'running' immediately", () => {
    const state = { Running: true, RestartCount: 0, StartedAt: "2026-12-22T09:04:00Z" };
    expect(parseContainerState(state, Date.parse(state.StartedAt)).live_status).toBe("running");
  });

  test("Running:false + ExitCode=0 → 'stopped'", () => {
    expect(parseContainerState({ Running: false, ExitCode: 0 })).toEqual({
      live_status: "stopped",
      live_exit_code: 0,
    });
  });

  test("Running:false + ExitCode!=0 → 'error' with the exit code preserved", () => {
    expect(parseContainerState({ Running: false, ExitCode: 1 })).toEqual({
      live_status: "error",
      live_exit_code: 1,
    });
    expect(parseContainerState({ Running: false, ExitCode: 137 })).toEqual({
      live_status: "error",
      live_exit_code: 137,
    });
  });

  test("OOMKilled is 'error' even with ExitCode=0 (kernel killed before code was set)", () => {
    expect(parseContainerState({ Running: false, ExitCode: 0, OOMKilled: true })).toEqual({
      live_status: "error",
      live_exit_code: 0,
    });
  });
});

describe("#71 reconcileOnce — dual-field model, both directions", () => {
  beforeEach(() => {
    db.query("DELETE FROM projects").run();
  });

  function mockInspect(map: Record<string, Awaited<ReturnType<Inspector>>>): Inspector {
    return async (containerId: string) => {
      const result = map[containerId];
      if (!result) throw new Error(`mockInspect missing fixture for ${containerId}`);
      return result;
    };
  }

  test("DB says running, Docker says Exited(1) → live_status='error', exit_code=1, recorded stays untouched", async () => {
    const p = makeProject("a", "running", "container-A");
    await reconcileOnce(
      mockInspect({
        "container-A": { ok: true, state: { Running: false, ExitCode: 1 } },
      }),
    );
    const row = requireRow(
      db
        .query<
          {
            status: string;
            live_status: string;
            live_exit_code: number;
            live_error: string | null;
          },
          import("bun:sqlite").SQLQueryBindings[]
        >("SELECT status, live_status, live_exit_code, live_error FROM projects WHERE id = ?")
        .get(p.id),
    );
    expect(row.status).toBe("running");
    expect(row.live_status).toBe("error");
    expect(row.live_exit_code).toBe(1);
    expect(row.live_error).toBeNull();
  });

  test("DB says error, Docker says running → live_status='running', recorded stays 'error'", async () => {
    const p = makeProject("a", "error", "container-A");
    await reconcileOnce(
      mockInspect({
        "container-A": { ok: true, state: { Running: true, ExitCode: 0 } },
      }),
    );
    const row = requireRow(
      db
        .query<
          {
            status: string;
            live_status: string;
            live_exit_code: number | null;
          },
          import("bun:sqlite").SQLQueryBindings[]
        >("SELECT status, live_status, live_exit_code FROM projects WHERE id = ?")
        .get(p.id),
    );
    expect(row.status).toBe("error");
    expect(row.live_status).toBe("running");
    expect(row.live_exit_code).toBeNull();
  });

  test("Docker 404 → live_status='missing', exit_code=null", async () => {
    const p = makeProject("a", "running", "container-gone");
    await reconcileOnce(mockInspect({ "container-gone": { ok: false, kind: "missing" } }));
    const row = requireRow(
      db
        .query<
          {
            live_status: string;
            live_exit_code: number | null;
            live_error: string | null;
          },
          import("bun:sqlite").SQLQueryBindings[]
        >("SELECT live_status, live_exit_code, live_error FROM projects WHERE id = ?")
        .get(p.id),
    );
    expect(row.live_status).toBe("missing");
    expect(row.live_exit_code).toBeNull();
    expect(row.live_error).toBeNull();
  });

  test("inspect failure → preserves prior live_*, records live_error (load-bearing)", async () => {
    const p = makeProject("a", "running", "container-A");
    await reconcileOnce(
      mockInspect({
        "container-A": { ok: true, state: { Running: true, ExitCode: 0 } },
      }),
    );
    let row = requireRow(
      db
        .query<
          {
            live_status: string;
            live_checked_at: string;
            live_error: string | null;
          },
          import("bun:sqlite").SQLQueryBindings[]
        >("SELECT live_status, live_checked_at, live_error FROM projects WHERE id = ?")
        .get(p.id),
    );
    expect(row.live_status).toBe("running");
    expect(row.live_error).toBeNull();
    const firstCheckedAt = row.live_checked_at;

    await new Promise((r) => setTimeout(r, 1100));
    await reconcileOnce(
      mockInspect({
        "container-A": { ok: false, kind: "error", message: "ECONNREFUSED" },
      }),
    );
    row = requireRow(
      db
        .query<
          {
            live_status: string;
            live_checked_at: string;
            live_error: string | null;
          },
          import("bun:sqlite").SQLQueryBindings[]
        >("SELECT live_status, live_checked_at, live_error FROM projects WHERE id = ?")
        .get(p.id),
    );
    expect(row.live_status).toBe("running");
    expect(row.live_error).toBe("ECONNREFUSED");
    expect(row.live_checked_at).toBe(firstCheckedAt);

    await reconcileOnce(
      mockInspect({
        "container-A": { ok: true, state: { Running: false, ExitCode: 0 } },
      }),
    );
    row = requireRow(
      db
        .query<
          {
            live_status: string;
            live_checked_at: string;
            live_error: string | null;
          },
          import("bun:sqlite").SQLQueryBindings[]
        >("SELECT live_status, live_checked_at, live_error FROM projects WHERE id = ?")
        .get(p.id),
    );
    expect(row.live_status).toBe("stopped");
    expect(row.live_error).toBeNull();
    expect(row.live_checked_at).not.toBe(firstCheckedAt);
  });

  test("projects with container_id IS NULL are skipped — no inspect calls", async () => {
    makeProject("never-started", "stopped", null);
    let calls = 0;
    await reconcileOnce(async () => {
      calls++;
      return { ok: true, state: { Running: true, ExitCode: 0 } };
    });
    expect(calls).toBe(0);
  });

  test("a container replaced during inspect does not overwrite the new container's state", async () => {
    const p = makeProject("a", "running", "old");
    await reconcileOnce(async () => {
      db.query("UPDATE projects SET container_id = 'new' WHERE id = ?").run(p.id);
      return { ok: true, state: { Running: true, Restarting: true, ExitCode: 7 } };
    });
    expect(db.query("SELECT live_status FROM projects WHERE id = ?").get(p.id)).toEqual({
      live_status: null,
    });
  });

  test("a failed inspect of a replaced container does not mark the new container", async () => {
    const p = makeProject("a", "running", "old");
    await reconcileOnce(async () => {
      db.query("UPDATE projects SET container_id = 'new' WHERE id = ?").run(p.id);
      return { ok: false, kind: "error", message: "inspect 500" };
    });
    expect(db.query("SELECT live_error FROM projects WHERE id = ?").get(p.id)).toEqual({
      live_error: null,
    });
  });

  test("walks every project with container_id, not just status='running'", async () => {
    const a = makeProject("a", "running", "c1");
    const b = makeProject("b", "stopped", "c2");
    const c = makeProject("c", "error", "c3");

    await reconcileOnce(
      mockInspect({
        c1: { ok: true, state: { Running: false, ExitCode: 1 } },
        c2: { ok: true, state: { Running: true, ExitCode: 0 } },
        c3: { ok: true, state: { Running: true, ExitCode: 0 } },
      }),
    );

    const rows = db
      .query<
        { id: number; status: string; live_status: string },
        import("bun:sqlite").SQLQueryBindings[]
      >(`SELECT id, status, live_status FROM projects WHERE id IN (?, ?, ?) ORDER BY id`)
      .all(a.id, b.id, c.id);
    expect(rows[0]).toMatchObject({ status: "running", live_status: "error" });
    expect(rows[1]).toMatchObject({ status: "stopped", live_status: "running" });
    expect(rows[2]).toMatchObject({ status: "error", live_status: "running" });
  });
});

describe("an app that Moor stopped", () => {
  beforeEach(() => {
    db.query("DELETE FROM projects").run();
  });

  const killed = { Running: false, ExitCode: 137 };
  const inspected =
    (state: ContainerState): Inspector =>
    async () => ({ ok: true, state });
  const inspectFails: Inspector = async () => ({ ok: false, kind: "error", message: "timeout" });

  function liveState(id: number) {
    return db
      .query("SELECT live_status, live_exit_code, live_error FROM projects WHERE id = ?")
      .get(id);
  }

  test("is stopped at once, not crashed, when Docker had to kill it", async () => {
    const { id } = makeProject("a", "running", "C");
    await reconcileOnce(inspected({ Running: true }));
    const stop = recordLiveStop(id, "C", true, inspected(killed));
    expect(liveState(id)).toMatchObject({ live_status: "stopped" });
    await stop;
    expect(liveState(id)).toEqual({
      live_status: "stopped",
      live_exit_code: 137,
      live_error: null,
    });
  });

  test("ignores a check that began before the stop", async () => {
    const { id } = makeProject("a", "running", "C");
    const stopDuringInspect: Inspector = async () => {
      await recordLiveStop(id, "C", true, inspected(killed));
      return { ok: true, state: { Running: true } };
    };
    await reconcileOnce(stopDuringInspect);
    expect(liveState(id)).toMatchObject({ live_status: "stopped", live_exit_code: 137 });

    expect(await requireLiveContainer({ id, container_id: "C" }, stopDuringInspect)).toEqual({
      ok: false,
      reason: "not_running",
      live_status: "stopped",
    });
    expect(liveState(id)).toMatchObject({ live_status: "stopped", live_exit_code: 137 });
  });

  test("keeps showing a crash that happened before the stop", async () => {
    const { id } = makeProject("a", "running", "C");
    await recordLiveStop(id, "C", false, inspected({ Running: false, ExitCode: 3 }));
    expect(liveState(id)).toMatchObject({ live_status: "error", live_exit_code: 3 });
  });

  test("stays stopped when it is stopped twice", async () => {
    const { id } = makeProject("a", "running", "C");
    await recordLiveStop(id, "C", true, inspected(killed));
    await recordLiveStop(id, "C", false, inspected(killed));
    expect(liveState(id)).toMatchObject({ live_status: "stopped", live_exit_code: 137 });
  });

  test("stays stopped whatever a later build records", async () => {
    const { id } = makeProject("a", "stopped", "C");
    await recordLiveStop(id, "C", true, inspected(killed));
    for (const status of ["building", "error", "stopped"]) {
      db.query("UPDATE projects SET status = ? WHERE id = ?").run(status, id);
      await reconcileOnce(inspected(killed));
      expect(liveState(id)).toMatchObject({ live_status: "stopped", live_exit_code: 137 });
    }
    expect(await requireLiveContainer({ id, container_id: "C" }, inspected(killed))).toEqual({
      ok: false,
      reason: "not_running",
      live_status: "stopped",
    });
  });

  test("is stopped even if Docker cannot be inspected right after the stop", async () => {
    const { id } = makeProject("a", "stopped", "C");
    await recordLiveStop(id, "C", true, inspectFails);
    expect(liveState(id)).toEqual({
      live_status: "stopped",
      live_exit_code: null,
      live_error: "timeout",
    });
    await reconcileOnce(inspected(killed));
    expect(liveState(id)).toEqual({
      live_status: "stopped",
      live_exit_code: 137,
      live_error: null,
    });
  });

  test("shows a crash when it ran out of memory", async () => {
    const { id } = makeProject("a", "stopped", "C");
    await recordLiveStop(id, "C", true, inspected({ ...killed, OOMKilled: true }));
    expect(liveState(id)).toMatchObject({ live_status: "error", live_exit_code: 137 });
  });

  test("shows a crash after it is started outside Moor", async () => {
    const { id } = makeProject("a", "stopped", "C");
    await recordLiveStop(id, "C", true, inspected(killed));
    await reconcileOnce(inspected({ Running: true }));
    expect(liveState(id)).toMatchObject({ live_status: "running" });
    await reconcileOnce(inspected(killed));
    expect(liveState(id)).toMatchObject({ live_status: "error" });
  });
});

test("a crash is not hidden when a build recorded 'stopped' without stopping the app", async () => {
  db.query("DELETE FROM projects").run();
  const { id } = makeProject("a", "stopped", "C");
  const target = { id, container_id: "C" };
  for (const ExitCode of [1, 137]) {
    await reconcileOnce(async () => ({ ok: true, state: { Running: true } }));
    expect(
      await requireLiveContainer(target, async () => ({
        ok: true,
        state: { Running: false, ExitCode },
      })),
    ).toEqual({ ok: false, reason: "not_running", live_status: "error" });
  }
});

describe("#73 requireLiveContainer — action-path gate", () => {
  beforeEach(() => {
    db.query("DELETE FROM projects").run();
  });

  function mockInspect(map: Record<string, Awaited<ReturnType<Inspector>>>): Inspector {
    return async (containerId: string) => {
      const r = map[containerId];
      if (!r) throw new Error(`mockInspect missing fixture for ${containerId}`);
      return r;
    };
  }

  test("container_id null → no_container (no Docker call)", async () => {
    const p = requireRow(
      db
        .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
          "INSERT INTO projects (name, status) VALUES ('a', 'running') RETURNING id",
        )
        .get(),
    );
    let inspectCalls = 0;
    const result = await requireLiveContainer({ id: p.id, container_id: null }, async () => {
      inspectCalls++;
      throw new Error("should not be called");
    });
    expect(result).toEqual({ ok: false, reason: "no_container" });
    expect(inspectCalls).toBe(0);
  });

  test("Docker says Running:true → ok, opportunistically writes live_*", async () => {
    const p = requireRow(
      db
        .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
          "INSERT INTO projects (name, status, container_id) VALUES ('a', 'error', 'C') RETURNING id",
        )
        .get(),
    );
    const result = await requireLiveContainer(
      { id: p.id, container_id: "C" },
      mockInspect({ C: { ok: true, state: { Running: true, ExitCode: 0 } } }),
    );
    expect(result).toEqual({ ok: true });

    const row = requireRow(
      db
        .query<
          { live_status: string; live_exit_code: number | null },
          import("bun:sqlite").SQLQueryBindings[]
        >("SELECT live_status, live_exit_code FROM projects WHERE id = ?")
        .get(p.id),
    );
    expect(row.live_status).toBe("running");
    expect(row.live_exit_code).toBeNull();
  });

  test("a crash loop blocks actions during backoff but not while the app is up", async () => {
    const p = makeProject("a", "running", "C");
    const target = { id: p.id, container_id: "C" };
    const backoff = { Running: true, Restarting: true, ExitCode: 7 };
    const up = { Running: true, RestartCount: 7, StartedAt: new Date().toISOString() };

    expect(
      await requireLiveContainer(target, mockInspect({ C: { ok: true, state: backoff } })),
    ).toEqual({ ok: false, reason: "not_running", live_status: "restarting" });
    expect(await requireLiveContainer(target, mockInspect({ C: { ok: true, state: up } }))).toEqual(
      { ok: true },
    );
  });

  test("Docker says exited(1) → not_running with live_status='error'", async () => {
    const p = requireRow(
      db
        .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
          "INSERT INTO projects (name, status, container_id) VALUES ('a', 'running', 'C') RETURNING id",
        )
        .get(),
    );
    const result = await requireLiveContainer(
      { id: p.id, container_id: "C" },
      mockInspect({ C: { ok: true, state: { Running: false, ExitCode: 1 } } }),
    );
    expect(result).toEqual({ ok: false, reason: "not_running", live_status: "error" });
  });

  test("Docker 404 → missing", async () => {
    const p = requireRow(
      db
        .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
          "INSERT INTO projects (name, status, container_id) VALUES ('a', 'running', 'C') RETURNING id",
        )
        .get(),
    );
    const result = await requireLiveContainer(
      { id: p.id, container_id: "C" },
      mockInspect({ C: { ok: false, kind: "missing" } }),
    );
    expect(result).toEqual({ ok: false, reason: "missing" });
  });

  test("Docker unreachable → docker_error (distinct from not_running)", async () => {
    const p = requireRow(
      db
        .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
          "INSERT INTO projects (name, status, container_id) VALUES ('a', 'running', 'C') RETURNING id",
        )
        .get(),
    );
    const result = await requireLiveContainer(
      { id: p.id, container_id: "C" },
      mockInspect({ C: { ok: false, kind: "error", message: "ECONNREFUSED" } }),
    );
    expect(result).toEqual({ ok: false, reason: "docker_error", message: "ECONNREFUSED" });
  });

  test("liveRequireErrorResponse maps each variant to the right HTTP code", async () => {
    expect(liveRequireErrorResponse({ ok: true })).toBeNull();
    expect(responseStatus(liveRequireErrorResponse({ ok: false, reason: "no_container" }))).toBe(
      400,
    );
    expect(responseStatus(liveRequireErrorResponse({ ok: false, reason: "missing" }))).toBe(409);
    expect(
      responseStatus(
        liveRequireErrorResponse({
          ok: false,
          reason: "not_running",
          live_status: "error",
        }),
      ),
    ).toBe(409);
    expect(
      responseStatus(liveRequireErrorResponse({ ok: false, reason: "docker_error", message: "x" })),
    ).toBe(503);
  });
});

describe("#77 reconcileProjectStatusAfterInterrupt (extracted helper)", () => {
  beforeEach(() => {
    db.query("DELETE FROM projects").run();
  });

  function mockInspect(map: Record<string, Awaited<ReturnType<Inspector>>>): Inspector {
    return async (containerId: string) => {
      const r = map[containerId];
      if (!r) throw new Error(`mockInspect missing fixture for ${containerId}`);
      return r;
    };
  }

  test("null container_id → status='stopped' (no Docker call)", async () => {
    const p = requireRow(
      db
        .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
          "INSERT INTO projects (name, status) VALUES ('a', 'building') RETURNING id",
        )
        .get(),
    );
    const result = await reconcileProjectStatusAfterInterrupt(p.id, null, async () => {
      throw new Error("should not be called");
    });
    expect(result).toBe("stopped");
    const row = requireRow(
      db
        .query<
          {
            status: string;
          },
          import("bun:sqlite").SQLQueryBindings[]
        >("SELECT status FROM projects WHERE id = ?")
        .get(p.id),
    );
    expect(row.status).toBe("stopped");
  });

  test("container is running → status='running' (existing container survived the interrupt)", async () => {
    const p = requireRow(
      db
        .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
          "INSERT INTO projects (name, status, container_id) VALUES ('a', 'building', 'C') RETURNING id",
        )
        .get(),
    );
    const result = await reconcileProjectStatusAfterInterrupt(
      p.id,
      "C",
      mockInspect({ C: { ok: true, state: { Running: true, ExitCode: 0 } } }),
    );
    expect(result).toBe("running");
    const row = requireRow(
      db
        .query<
          {
            status: string;
          },
          import("bun:sqlite").SQLQueryBindings[]
        >("SELECT status FROM projects WHERE id = ?")
        .get(p.id),
    );
    expect(row.status).toBe("running");
  });

  test("container exists but stopped → status='stopped'", async () => {
    const p = requireRow(
      db
        .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
          "INSERT INTO projects (name, status, container_id) VALUES ('a', 'building', 'C') RETURNING id",
        )
        .get(),
    );
    const result = await reconcileProjectStatusAfterInterrupt(
      p.id,
      "C",
      mockInspect({ C: { ok: true, state: { Running: false, ExitCode: 0 } } }),
    );
    expect(result).toBe("stopped");
  });

  test("Docker 404 or unreachable → status='stopped' (don't claim running without proof)", async () => {
    const p = requireRow(
      db
        .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
          "INSERT INTO projects (name, status, container_id) VALUES ('a', 'building', 'C') RETURNING id",
        )
        .get(),
    );
    const result = await reconcileProjectStatusAfterInterrupt(
      p.id,
      "C",
      mockInspect({ C: { ok: false, kind: "error", message: "ECONNREFUSED" } }),
    );
    expect(result).toBe("stopped");
  });

  test("deliberately does NOT return 'error' — that would conflate interrupted-deploy with broken-project", async () => {
    const p = requireRow(
      db
        .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
          "INSERT INTO projects (name, status, container_id) VALUES ('a', 'building', 'C') RETURNING id",
        )
        .get(),
    );

    const result = await reconcileProjectStatusAfterInterrupt(
      p.id,
      "C",
      mockInspect({ C: { ok: false, kind: "missing" } }),
    );
    expect(result).toBe("stopped");
    expect(result).not.toBe("error");
  });
});

describe("realInspect response validation", () => {
  let restoreFetch: () => void = () => {};
  afterEach(() => restoreFetch());

  function inspectReturns(response: () => Response): void {
    const handler = async (): Promise<Response> => response();
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(handler, { preconnect: () => {} }),
    );
    restoreFetch = () => fetchSpy.mockRestore();
  }

  test("a 200 response without a valid State object is an error, not a state", async () => {
    for (const body of [{}, { State: null }, { State: { Running: "yes" } }]) {
      inspectReturns(() => Response.json(body));
      expect(await realInspect("C")).toEqual({
        ok: false,
        kind: "error",
        message: "inspect returned no valid State object",
      });
      restoreFetch();
    }
  });

  test("a 200 non-JSON response is an error", async () => {
    inspectReturns(() => new Response("not json"));
    expect(await realInspect("C")).toEqual({
      ok: false,
      kind: "error",
      message: "inspect returned no valid State object",
    });
  });

  test("a 200 response with a valid State object is returned", async () => {
    inspectReturns(() => Response.json({ State: { Running: false, ExitCode: 2 } }));
    expect(await realInspect("C")).toEqual({ ok: true, state: { Running: false, ExitCode: 2 } });
  });

  test("restart details are read from both levels of the inspect response", async () => {
    const state = {
      Running: true,
      Restarting: true,
      ExitCode: 7,
      StartedAt: "2026-12-22T09:04:00Z",
    };
    inspectReturns(() => Response.json({ RestartCount: 7, State: state }));
    expect(await realInspect("C")).toEqual({ ok: true, state: { ...state, RestartCount: 7 } });
  });

  test("the health deadline covers the configured start period, retries and Docker's defaults", async () => {
    const second = 1_000_000_000;
    for (const [Healthcheck, deadlineMs] of [
      [
        { StartPeriod: 60 * second, Interval: 10 * second, Timeout: 2 * second, Retries: 2 },
        96_000,
      ],
      [
        {
          StartPeriod: 5 * second,
          StartInterval: 30 * second,
          Interval: second,
          Timeout: second,
          Retries: 1,
        },
        43_000,
      ],
      [{ Test: ["CMD", "true"] }, 215_000],
    ] as const) {
      inspectReturns(() =>
        Response.json({
          State: { Running: true, Health: { Status: "starting" } },
          Config: { Healthcheck },
        }),
      );
      expect(await realInspect("C")).toEqual({
        ok: true,
        state: { Running: true, Health: { Status: "starting", deadlineMs } },
      });
      restoreFetch();
    }
  });

  test("a container with its health check disabled has no health state", async () => {
    inspectReturns(() => Response.json({ State: { Running: true, Health: { Status: "none" } } }));
    expect(await realInspect("C")).toEqual({ ok: true, state: { Running: true } });
  });
});
