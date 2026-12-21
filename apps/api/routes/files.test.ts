process.env.MOOR_DB_PATH = ":memory:";

import { beforeEach, describe, expect, test } from "bun:test";
import { z } from "zod";

const { default: db, requireRow } = await import("../db");
const { handleFiles, getProjectFiles, getResolvedProjectFiles } = await import("./files");

async function call(method: string, path: string, body?: unknown): Promise<Response> {
  const req = new Request(`http://localhost${path}`, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const res = await handleFiles(req, new URL(req.url));
  if (!res) throw new Error(`handleFiles returned null for ${method} ${path}`);
  return res;
}

function makeProject(name: string): number {
  const row = requireRow(
    db
      .query<
        {
          id: number;
        },
        import("bun:sqlite").SQLQueryBindings[]
      >("INSERT INTO projects (name) VALUES (?) RETURNING id")
      .get(name),
  );
  return row.id;
}

const PresentedFile = z.object({
  id: z.number(),
  project_id: z.number(),
  path: z.string(),
  mode: z.string(),
  source: z.string(),
  env_ref: z.string().nullable(),
});

describe("file injection routes", () => {
  beforeEach(() => {
    db.query("DELETE FROM project_files").run();
    db.query("DELETE FROM env_vars").run();
    db.query("DELETE FROM projects").run();
  });

  test("POST creates an inline file and never echoes raw content", async () => {
    const pid = makeProject("app");
    const res = await call("POST", `/api/projects/${pid}/files`, {
      path: "/etc/app/config.yml",
      content: "secret: true",
      mode: "0600",
    });
    expect(res.status).toBe(201);
    const body = PresentedFile.extend({ content: z.string().optional() }).parse(await res.json());
    expect(body.path).toBe("/etc/app/config.yml");
    expect(body.mode).toBe("0600");
    expect(body.source).toBe("inline");
    expect(body.env_ref).toBeNull();
    expect(body.content).toBeUndefined();

    const stored = requireRow(
      db
        .query<
          {
            content: string;
          },
          import("bun:sqlite").SQLQueryBindings[]
        >("SELECT content FROM project_files WHERE id = ?")
        .get(body.id),
    );
    expect(stored.content).toBe("secret: true");
  });

  test("POST defaults the mode to 0644 when omitted", async () => {
    const pid = makeProject("app");
    const res = await call("POST", `/api/projects/${pid}/files`, {
      path: "/a.txt",
      content: "x",
    });
    expect(PresentedFile.parse(await res.json()).mode).toBe("0644");
  });

  test("POST with env_ref records source=env, no inline content", async () => {
    const pid = makeProject("app");
    const res = await call("POST", `/api/projects/${pid}/files`, {
      path: "/etc/ssl/key.pem",
      env_ref: "TLS_KEY",
      mode: "0600",
    });
    expect(res.status).toBe(201);
    const body = PresentedFile.parse(await res.json());
    expect(body.source).toBe("env");
    expect(body.env_ref).toBe("TLS_KEY");
  });

  test("POST is an upsert by path: re-posting the same path updates content/mode and returns 200", async () => {
    const pid = makeProject("app");
    const first = await call("POST", `/api/projects/${pid}/files`, {
      path: "/etc/cert.pem",
      content: "v1",
      mode: "0644",
    });
    expect(first.status).toBe(201);
    const second = await call("POST", `/api/projects/${pid}/files`, {
      path: "/etc/cert.pem",
      content: "v2",
      mode: "0600",
    });
    expect(second.status).toBe(200);

    const rows = db
      .query<{ content: string; mode: string }, import("bun:sqlite").SQLQueryBindings[]>(
        "SELECT content, mode FROM project_files WHERE project_id = ? AND path = ?",
      )
      .all(pid, "/etc/cert.pem");
    expect(rows).toEqual([{ content: "v2", mode: "0600" }]);
  });

  test("GET lists files for the project, sorted by path", async () => {
    const pid = makeProject("app");
    await call("POST", `/api/projects/${pid}/files`, { path: "/z.txt", content: "z" });
    await call("POST", `/api/projects/${pid}/files`, { path: "/a.txt", content: "a" });
    const response = await call("GET", `/api/projects/${pid}/files`);
    const rows = z.array(PresentedFile).parse(await response.json());
    expect(rows.map((r) => r.path)).toEqual(["/a.txt", "/z.txt"]);
  });

  test("POST rejects bad path, bad mode, and bad content/env_ref combinations", async () => {
    const pid = makeProject("app");
    expect(
      (await call("POST", `/api/projects/${pid}/files`, { path: "rel", content: "x" })).status,
    ).toBe(400);
    expect(
      (await call("POST", `/api/projects/${pid}/files`, { path: "/proc/1", content: "x" })).status,
    ).toBe(400);
    expect(
      (await call("POST", `/api/projects/${pid}/files`, { path: "/a", content: "x", mode: "999" }))
        .status,
    ).toBe(400);

    expect((await call("POST", `/api/projects/${pid}/files`, { path: "/a" })).status).toBe(400);

    expect(
      (await call("POST", `/api/projects/${pid}/files`, { path: "/a", content: "x", env_ref: "E" }))
        .status,
    ).toBe(400);
  });

  test("POST 404 when the project does not exist", async () => {
    const res = await call("POST", "/api/projects/99999/files", { path: "/a", content: "x" });
    expect(res.status).toBe(404);
  });

  test("DELETE removes a file spec; 404 when it is not on this project", async () => {
    const p1 = makeProject("app1");
    const p2 = makeProject("app2");
    const createdResponse = await call("POST", `/api/projects/${p1}/files`, {
      path: "/a",
      content: "x",
    });
    const created = PresentedFile.parse(await createdResponse.json());

    expect((await call("DELETE", `/api/projects/${p2}/files/${created.id}`)).status).toBe(404);

    const ok = await call("DELETE", `/api/projects/${p1}/files/${created.id}`);
    expect(ok.status).toBe(200);
    expect(z.object({ ok: z.boolean() }).parse(await ok.json()).ok).toBe(true);
    expect(db.query("SELECT id FROM project_files WHERE id = ?").get(created.id)).toBeNull();
  });

  test("getProjectFiles returns raw specs; getResolvedProjectFiles resolves env_ref + numeric mode", async () => {
    const pid = makeProject("app");
    await call("POST", `/api/projects/${pid}/files`, {
      path: "/a.conf",
      content: "inline",
      mode: "0644",
    });
    await call("POST", `/api/projects/${pid}/files`, {
      path: "/b.key",
      env_ref: "B_KEY",
      mode: "0600",
    });

    const specs = getProjectFiles(pid);
    expect(specs).toHaveLength(2);

    const resolved = getResolvedProjectFiles(pid, [{ key: "B_KEY", value: "PEM" }]);
    const byPath = Object.fromEntries(resolved.map((f) => [f.path, f]));
    expect(byPath["/a.conf"]).toEqual({ path: "/a.conf", content: "inline", mode: 0o644 });
    expect(byPath["/b.key"]).toEqual({ path: "/b.key", content: "PEM", mode: 0o600 });
  });

  test("getResolvedProjectFiles throws when an env_ref is unset on the project", () => {
    const pid = makeProject("app");
    db.query(
      "INSERT INTO project_files (project_id, path, content, env_ref, mode) VALUES (?, '/k', NULL, 'MISSING', '0600')",
    ).run(pid);
    expect(() => getResolvedProjectFiles(pid, [])).toThrow('references env var "MISSING"');
  });

  test("ON DELETE CASCADE: deleting the project removes its file specs", async () => {
    const pid = makeProject("app");
    await call("POST", `/api/projects/${pid}/files`, { path: "/a", content: "x" });
    db.query("DELETE FROM projects WHERE id = ?").run(pid);
    expect(getProjectFiles(pid)).toEqual([]);
  });
});
