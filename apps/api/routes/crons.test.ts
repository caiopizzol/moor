process.env.MOOR_DB_PATH = ":memory:";

import { beforeEach, describe, expect, test } from "bun:test";
import { z } from "zod";

const { default: db, requireRow } = await import("../db");
const { handleCrons } = await import("./crons");

async function errorMessage(res: Response): Promise<string> {
  return z.object({ error: z.string() }).parse(await res.json()).error;
}

async function call(method: string, path: string, body?: unknown): Promise<Response> {
  const req = new Request(`http://localhost${path}`, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const res = await handleCrons(req, new URL(req.url));
  if (!res) throw new Error(`handleCrons returned null for ${method} ${path}`);
  return res;
}

describe("#73 POST /api/crons/:id/run live-check wiring", () => {
  beforeEach(() => {
    db.query("DELETE FROM runs").run();
    db.query("DELETE FROM crons").run();
    db.query("DELETE FROM projects").run();
  });

  test("rejects with 400 no_container when target project has no container_id", async () => {
    const p = requireRow(
      db
        .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
          "INSERT INTO projects (name, status) VALUES ('a', 'running') RETURNING id",
        )
        .get(),
    );
    const cron = requireRow(
      db
        .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
          `INSERT INTO crons (project_id, name, schedule, command)
         VALUES (?, 'c', '* * * * *', 'echo') RETURNING id`,
        )
        .get(p.id),
    );

    const res = await call("POST", `/api/crons/${cron.id}/run`);
    expect(res.status).toBe(400);
    expect(await errorMessage(res)).toBe("Project has no container; build/start it first");

    const runs = requireRow(
      db
        .query<
          {
            n: number;
          },
          import("bun:sqlite").SQLQueryBindings[]
        >("SELECT COUNT(*) as n FROM runs WHERE cron_id = ?")
        .get(cron.id),
    );
    expect(runs.n).toBe(0);
  });
});

describe("cron timeout configuration", () => {
  beforeEach(() => {
    db.query("DELETE FROM runs").run();
    db.query("DELETE FROM crons").run();
    db.query("DELETE FROM projects").run();
  });

  test("create defaults to 10 minutes and accepts a multi-hour timeout", async () => {
    const project = requireRow(
      db
        .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
          "INSERT INTO projects (name) VALUES ('timeouts') RETURNING id",
        )
        .get(),
    );

    const defaultRes = await call("POST", `/api/projects/${project.id}/crons`, {
      name: "default",
      schedule: "0 3 * * *",
      command: "echo default",
    });
    expect(defaultRes.status).toBe(201);
    expect(await defaultRes.json()).toMatchObject({
      timeout_ms: 600_000,
    });

    const longRes = await call("POST", `/api/projects/${project.id}/crons`, {
      name: "pipeline",
      schedule: "30 7 * * *",
      command: "run-pipeline",
      timeout_ms: 6 * 60 * 60 * 1000,
    });
    expect(longRes.status).toBe(201);
    expect(await longRes.json()).toMatchObject({
      timeout_ms: 21_600_000,
    });
  });

  test("create and update reject invalid timeouts", async () => {
    const project = requireRow(
      db
        .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
          "INSERT INTO projects (name) VALUES ('invalid-timeout') RETURNING id",
        )
        .get(),
    );

    const createRes = await call("POST", `/api/projects/${project.id}/crons`, {
      name: "bad",
      schedule: "0 3 * * *",
      command: "echo bad",
      timeout_ms: 999,
    });
    expect(createRes.status).toBe(400);
    expect(await errorMessage(createRes)).toContain("timeout_ms must be an integer between");

    const cron = requireRow(
      db
        .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
          "INSERT INTO crons (project_id, name, schedule, command) VALUES (?, 'c', '* * * * *', 'echo') RETURNING id",
        )
        .get(project.id),
    );
    const updateRes = await call("PUT", `/api/crons/${cron.id}`, { timeout_ms: 604_800_001 });
    expect(updateRes.status).toBe(400);
    expect(await errorMessage(updateRes)).toContain("timeout_ms must be an integer between");
  });

  test("update persists the timeout", async () => {
    const project = requireRow(
      db
        .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
          "INSERT INTO projects (name) VALUES ('update-timeout') RETURNING id",
        )
        .get(),
    );
    const cron = requireRow(
      db
        .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
          "INSERT INTO crons (project_id, name, schedule, command) VALUES (?, 'c', '* * * * *', 'echo') RETURNING id",
        )
        .get(project.id),
    );

    const res = await call("PUT", `/api/crons/${cron.id}`, { timeout_ms: 10_800_000 });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ timeout_ms: 10_800_000 });
  });
});

describe("cron configuration safety", () => {
  let projectId: number;
  beforeEach(() => {
    db.query("DELETE FROM runs").run();
    db.query("DELETE FROM crons").run();
    db.query("DELETE FROM projects").run();
    projectId = requireRow(
      db
        .query<
          {
            id: number;
          },
          import("bun:sqlite").SQLQueryBindings[]
        >("INSERT INTO projects (name) VALUES ('cron-safety') RETURNING id")
        .get(),
    ).id;
  });
  const config = { name: "job", schedule: "* * * * *", command: "echo original" };
  test("create honors disabled state atomically and keeps the enabled default", async () => {
    for (const [patch, enabled] of [
      [{ enabled: false }, 0],
      [{ enabled: true }, 1],
      [{ enabled: 0 }, 0],
      [{ enabled: 1 }, 1],
      [{}, 1],
    ] as const) {
      const response = await call("POST", `/api/projects/${projectId}/crons`, {
        ...config,
        ...patch,
      });
      expect(response.status).toBe(201);
      const row = z.object({ id: z.number(), enabled: z.number() }).parse(await response.json());
      expect(row.enabled).toBe(enabled);
      expect(db.query("SELECT enabled FROM crons WHERE id = ?").get(row.id)).toEqual({ enabled });
      expect(db.query("SELECT id FROM crons WHERE id = ? AND enabled = 1").get(row.id)).toEqual(
        enabled ? { id: row.id } : null,
      );
    }
  });
  test("invalid enabled values cannot create or alter a scheduled job", async () => {
    const created = await call("POST", `/api/projects/${projectId}/crons`, config);
    const original = await created.json();
    const { id } = z.object({ id: z.number() }).parse(original);
    for (const enabled of [null, "false", "yes", "1", 2, -1, 0.5, [], {}]) {
      const create = await call("POST", `/api/projects/${projectId}/crons`, { ...config, enabled });
      expect(create.status).toBe(400);
      expect(await errorMessage(create)).toBe("enabled must be a boolean or 0 or 1");
      const update = await call("PUT", `/api/crons/${id}`, {
        enabled,
        command: "changed",
      });
      expect(update.status).toBe(400);
      expect(await errorMessage(update)).toBe("enabled must be a boolean or 0 or 1");
      expect(db.query("SELECT * FROM crons WHERE id = ?").get(id)).toEqual(original);
    }
    expect(db.query("SELECT COUNT(*) AS n FROM crons").get()).toEqual({ n: 1 });
  });
  test("update rejects blank or non-string names and commands without partial writes", async () => {
    const response = await call("POST", `/api/projects/${projectId}/crons`, config);
    const original = await response.json();
    const { id } = z.object({ id: z.number() }).parse(original);
    for (const field of ["name", "command"]) {
      for (const value of ["", " ", 42, false, null, [], {}]) {
        const result = await call("PUT", `/api/crons/${id}`, {
          enabled: false,
          [field]: value,
        });
        expect(result.status).toBe(400);
        expect(await errorMessage(result)).toBe(`${field} must be a non-empty string`);
        expect(db.query("SELECT * FROM crons WHERE id = ?").get(id)).toEqual(original);
      }
    }
  });
  test("update accepts boolean and numeric state changes while preserving command bytes", async () => {
    const response = await call("POST", `/api/projects/${projectId}/crons`, config);
    const original = z.object({ id: z.number() }).parse(await response.json());
    const command = 'printf "%s" "$VALUE"';
    for (const enabled of [false, true, 0, 1]) {
      const result = await call("PUT", `/api/crons/${original.id}`, {
        enabled,
        command,
        name: "renamed",
      });
      expect(result.status).toBe(200);
      expect(await result.json()).toMatchObject({
        enabled: Number(enabled),
        command,
        name: "renamed",
      });
    }
  });
});
