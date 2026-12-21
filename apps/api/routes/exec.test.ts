process.env.MOOR_DB_PATH = ":memory:";

import { beforeEach, describe, expect, test } from "bun:test";
import { z } from "zod";

const { default: db, requireRow } = await import("../db");
const { handleExec } = await import("./exec");

async function errorMessage(res: Response): Promise<string> {
  return z.object({ error: z.string() }).parse(await res.json()).error;
}

async function call(method: string, path: string, body?: unknown): Promise<Response> {
  const req = new Request(`http://localhost${path}`, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const res = await handleExec(req, new URL(req.url));
  if (!res) throw new Error(`handleExec returned null for ${method} ${path}`);
  return res;
}

describe("#73 POST /api/projects/:id/exec/async live-check wiring", () => {
  beforeEach(() => {
    db.query("DELETE FROM projects").run();
  });

  test("rejects with 400 no_container when project has no container_id", async () => {
    const p = requireRow(
      db
        .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
          "INSERT INTO projects (name, status) VALUES ('a', 'running') RETURNING id",
        )
        .get(),
    );

    const res = await call("POST", `/api/projects/${p.id}/exec/async`, {
      command: "echo hi",
    });
    expect(res.status).toBe(400);
    expect(await errorMessage(res)).toBe("Project has no container; build/start it first");
  });

  test("input validation (bad timeout_ms) still fires before the live check", async () => {
    const p = requireRow(
      db
        .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
          "INSERT INTO projects (name, status) VALUES ('b', 'running') RETURNING id",
        )
        .get(),
    );

    const res = await call("POST", `/api/projects/${p.id}/exec/async`, {
      command: "echo hi",
      timeout_ms: 500,
    });
    expect(res.status).toBe(400);
    expect(await errorMessage(res)).toContain("timeout_ms must be an integer between");
  });
  test("rejects non-object bodies and invalid commands before checking the container", async () => {
    const project = requireRow(
      db
        .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
          "INSERT INTO projects (name) VALUES ('invalid-exec') RETURNING id",
        )
        .get(),
    );
    const path = `/api/projects/${project.id}/exec/async`;
    for (const body of [null, [], 42, "echo hi"]) {
      const response = await call("POST", path, body);
      expect(response.status).toBe(400);
      expect(await errorMessage(response)).toBe("request body must be a JSON object");
    }
    for (const command of [null, false, true, 42, ["ls"], {}, "", " \n\t"]) {
      const response = await call("POST", path, { command });
      expect(response.status).toBe(400);
      expect(await errorMessage(response)).toBe("command must be a non-empty string");
    }
    const missing = await call("POST", path, {});
    expect(await errorMessage(missing)).toBe("command must be a non-empty string");
    expect(
      db.query("SELECT COUNT(*) AS n FROM exec_runs WHERE project_id = ?").get(project.id),
    ).toEqual({ n: 0 });
  });
  test("malformed JSON gets a fixed error without echoing command content", async () => {
    const project = requireRow(
      db
        .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
          "INSERT INTO projects (name) VALUES ('malformed-exec') RETURNING id",
        )
        .get(),
    );
    const request = new Request(`http://localhost/api/projects/${project.id}/exec/async`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: '{"command":"private-marker"',
    });
    const response = await handleExec(request, new URL(request.url));
    expect(response?.status).toBe(400);
    expect(await response?.text()).toBe('{"error":"invalid JSON body"}');
    expect(
      db.query("SELECT COUNT(*) AS n FROM exec_runs WHERE project_id = ?").get(project.id),
    ).toEqual({ n: 0 });
  });
});
