process.env.MOOR_DB_PATH = ":memory:";

import { afterAll, afterEach, beforeEach, describe, expect, test, spyOn } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

const { default: db, requireRow } = await import("./db");
const { handleRequest } = await import("./request-handler");

const originalApiKey = process.env.MOOR_API_KEY;
let upgradeCalls = 0;
let upgradeData: unknown;
const server = {
  upgrade(_request: Request, options: { data: unknown }) {
    upgradeCalls++;
    upgradeData = options.data;
    return true;
  },
};

const TokenBody = z.object({ token: z.string() });

function completeSetup(): void {
  db.query("INSERT INTO auth (id, password_hash) VALUES (1, 'unused-by-these-tests')").run();
}

function resetAuthState(): void {
  db.query("DELETE FROM sessions").run();
  db.query("DELETE FROM auth").run();
  delete process.env.MOOR_API_KEY;
  upgradeCalls = 0;
  upgradeData = undefined;
}

async function request(path: string, init?: RequestInit): Promise<Response | undefined> {
  return handleRequest(new Request(`http://localhost${path}`, init), server);
}

function requireResponse(response: Response | undefined): Response {
  if (!response) throw new Error("Expected a response");
  return response;
}

describe("HTTP authentication boundary", () => {
  beforeEach(resetAuthState);
  afterEach(resetAuthState);

  afterAll(() => {
    if (originalApiKey === undefined) delete process.env.MOOR_API_KEY;
    else process.env.MOOR_API_KEY = originalApiKey;
  });

  test("health remains public before setup", async () => {
    const res = await request("/api/health");
    expect(res?.status).toBe(200);
    expect(await res?.json()).toEqual({ ok: true });
  });

  test("before setup, auth and protected routes fail closed", async () => {
    const auth = await request("/api/auth/status");
    const protectedRoute = await request("/api/server/drain");
    expect(auth?.status).toBe(503);
    expect(protectedRoute?.status).toBe(503);
  });

  test("after setup, auth status remains public but protected routes require authentication", async () => {
    completeSetup();
    const auth = await request("/api/auth/status");
    const protectedRoute = await request("/api/server/drain");
    expect(auth?.status).toBe(200);
    expect(await auth?.json()).toEqual({ authenticated: false });
    expect(protectedRoute?.status).toBe(401);
  });

  test("a valid bearer token reaches the protected route dispatcher", async () => {
    completeSetup();
    process.env.MOOR_API_KEY = "test-api-key";
    const res = await request("/api/server/drain", {
      headers: { Authorization: "Bearer test-api-key" },
    });
    expect(res?.status).toBe(200);
  });

  test("the deploy endpoint is registered behind bearer authentication", async () => {
    completeSetup();
    process.env.MOOR_API_KEY = "test-api-key";
    const unauthorized = await request("/api/deploy", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "-invalid", run: false }),
    });
    const authorized = await request("/api/deploy", {
      method: "POST",
      headers: {
        Authorization: "Bearer test-api-key",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: "-invalid", run: false }),
    });

    expect(unauthorized?.status).toBe(401);
    expect(authorized?.status).toBe(400);
    expect(await authorized?.json()).toEqual({
      error: "name must start alphanumeric; allowed chars: a-z A-Z 0-9 _ -",
    });
  });

  test("only a valid session cookie reaches the protected route dispatcher", async () => {
    completeSetup();
    db.query(
      "INSERT INTO sessions (token, expires_at) VALUES ('valid-session', datetime('now', '+1 hour'))",
    ).run();

    const valid = await request("/api/server/drain", {
      headers: { Cookie: "moor_session=valid-session" },
    });
    const forged = await request("/api/server/drain", {
      headers: { Cookie: "moor_session=forged-session" },
    });

    expect(valid?.status).toBe(200);
    expect(forged?.status).toBe(401);
  });

  describe("writes sent by a browser", () => {
    const HOST = "moor.example.com";
    const SIBLING = "https://app.example.com";
    const invalidDeploy = JSON.stringify({ name: "-invalid", run: false });

    async function write(headers: Record<string, string>, path = "/api/deploy") {
      return request(path, {
        method: "POST",
        headers: { Host: HOST, "Content-Type": "text/plain", ...headers },
        body: invalidDeploy,
      });
    }

    beforeEach(() => {
      completeSetup();
      process.env.MOOR_API_KEY = "test-api-key";
      db.query(
        "INSERT INTO sessions (token, expires_at) VALUES ('valid-session', datetime('now', '+1 hour'))",
      ).run();
    });

    test.each<Record<string, string>>([
      { Origin: SIBLING },
      { Origin: "null" },
      { Origin: SIBLING, "Sec-Fetch-Site": "same-site" },
      { Origin: "https://evil.test", "Sec-Fetch-Site": "cross-site" },
      { "Sec-Fetch-Site": "same-site" },
    ])("are refused from another site: %p", async (headers) => {
      const res = await write({ Cookie: "moor_session=valid-session", ...headers });
      expect(res?.status).toBe(403);
      expect(await res?.json()).toEqual({ error: "Request came from another site" });
    });

    test.each<Record<string, string>>([
      {},
      { Origin: `https://${HOST}` },
      { Origin: `https://${HOST}`, "Sec-Fetch-Site": "same-origin" },
      { Host: "moor:3000", Origin: `https://${HOST}`, "Sec-Fetch-Site": "same-origin" },
    ])("reach the route from Moor's own pages and scripts: %p", async (headers) => {
      const res = await write({ Cookie: "moor_session=valid-session", ...headers });
      expect(res?.status).toBe(400);
    });

    test("another site cannot sign a visitor in", async () => {
      const forged = await write({ Origin: SIBLING }, "/api/auth/login");
      expect(forged?.status).toBe(403);
      const own = await write({ Origin: `https://${HOST}` }, "/api/auth/login");
      expect(own?.status).toBe(400);
    });

    test("another site cannot sign the admin out", async () => {
      const cookie = { Cookie: "moor_session=valid-session" };
      const forged = await write({ ...cookie, Origin: SIBLING }, "/api/auth/logout");
      expect(forged?.status).toBe(403);
      expect((await request("/api/server/drain", { headers: cookie }))?.status).toBe(200);
    });

    test("a bearer token is accepted from any origin", async () => {
      const res = await write({ Authorization: "Bearer test-api-key", Origin: SIBLING });
      expect(res?.status).toBe(400);
    });

    test("reads are not affected", async () => {
      const res = await request("/api/server/drain", {
        headers: { Cookie: "moor_session=valid-session", Host: HOST, Origin: SIBLING },
      });
      expect(res?.status).toBe(200);
    });
  });

  test("terminal upgrades are rejected before the server upgrade hook", async () => {
    completeSetup();
    const projectTerminal = await request("/api/projects/1/terminal");
    expect(projectTerminal?.status).toBe(401);
    expect(upgradeCalls).toBe(0);
  });

  test("terminal upgrades reject a lookalike Origin host", async () => {
    completeSetup();
    process.env.MOOR_API_KEY = "test-api-key";
    const res = await request("/api/projects/1/terminal", {
      headers: {
        Authorization: "Bearer test-api-key",
        Host: "example.com",
        Origin: "https://example.com.evil.test",
      },
    });
    expect(res?.status).toBe(403);
    expect(await res?.json()).toEqual({ error: "Origin mismatch" });
    expect(upgradeCalls).toBe(0);
  });

  test("terminal upgrades reject an opaque null Origin", async () => {
    completeSetup();
    process.env.MOOR_API_KEY = "test-api-key";
    const res = await request("/api/projects/1/terminal", {
      headers: {
        Authorization: "Bearer test-api-key",
        Host: "example.com",
        Origin: "null",
      },
    });
    expect(res?.status).toBe(403);
    expect(await res?.json()).toEqual({ error: "Origin mismatch" });
    expect(upgradeCalls).toBe(0);
  });

  test("terminal upgrades with a matching Origin reach the upgrade hook", async () => {
    completeSetup();
    process.env.MOOR_API_KEY = "test-api-key";
    db.query("INSERT INTO projects (id, name, container_id) VALUES (1, 'app', 'c1')").run();
    const docker = spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({ State: { Status: "running", Running: true } }),
    );
    try {
      const res = await request("/api/projects/1/terminal", {
        headers: {
          Authorization: "Bearer test-api-key",
          Host: "Example.com:8443",
          Origin: "https://example.com:8443",
        },
      });
      expect(res).toBeUndefined();
      expect(upgradeCalls).toBe(1);
      expect(upgradeData).toEqual({ projectId: 1, containerId: "c1" });
    } finally {
      docker.mockRestore();
      db.query("DELETE FROM projects").run();
    }
  });

  test("the removed server terminal route is not served", async () => {
    completeSetup();
    process.env.MOOR_API_KEY = "test-api-key";
    const res = await request("/api/terminal", {
      headers: { Authorization: "Bearer test-api-key" },
    });
    expect(res?.status).toBe(404);
    expect(upgradeCalls).toBe(0);
  });
});

describe("CLI password sessions", () => {
  beforeEach(async () => {
    resetAuthState();
    const hash = await Bun.password.hash("login-test-password", { algorithm: "argon2id" });
    db.query("INSERT INTO auth (id, password_hash) VALUES (1, ?)").run(hash);
    const clock = spyOn(Date, "now").mockReturnValue(Date.now() + 31_000);
    try {
      expect((await login())?.status).toBe(200);
    } finally {
      clock.mockRestore();
    }
    db.query("DELETE FROM sessions").run();
  });
  afterEach(resetAuthState);

  async function login(path = "/api/auth/token", password: unknown = "login-test-password") {
    return request(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password }),
    });
  }

  test("issues a 30-day bearer session and revokes only that session on logout", async () => {
    const res = await login();
    expect(res?.status).toBe(200);
    expect(res?.headers.get("cache-control")).toBe("no-store");
    expect(res?.headers.has("set-cookie")).toBe(false);
    const { token } = TokenBody.parse(await requireResponse(res).json());
    const row = requireRow(
      db
        .query<{ created_at: string; expires_at: string }, import("bun:sqlite").SQLQueryBindings[]>(
          "SELECT created_at, expires_at FROM sessions WHERE token = ?",
        )
        .get(token),
    );
    expect(Date.parse(row.expires_at) - Date.parse(row.created_at)).toBe(30 * 24 * 3600_000);
    const other = await login();
    const { token: otherToken } = TokenBody.parse(await requireResponse(other).json());
    const headers = { Authorization: `bEaReR ${token}` };
    expect((await request("/api/server/drain", { headers }))?.status).toBe(200);
    expect((await request("/api/auth/logout", { method: "POST", headers }))?.status).toBe(200);
    expect((await request("/api/server/drain", { headers }))?.status).toBe(401);
    expect(
      (await request("/api/server/drain", { headers: { Authorization: `Bearer ${otherToken}` } }))
        ?.status,
    ).toBe(200);
  });

  test("browser login keeps its 72-hour cookie and logout behavior", async () => {
    const res = await login("/api/auth/login");
    expect(await requireResponse(res).json()).toEqual({ ok: true });
    const cookie = requireResponse(res).headers.get("set-cookie");
    if (!cookie) throw new Error("Expected session cookie");
    expect(cookie).toContain("Max-Age=259200");
    const firstCookie = cookie.split(";")[0];
    if (!firstCookie) throw new Error("Expected cookie value");
    const headers = { Cookie: firstCookie };
    expect((await request("/api/server/drain", { headers }))?.status).toBe(200);
    await request("/api/auth/logout", { method: "POST", headers });
    expect((await request("/api/server/drain", { headers }))?.status).toBe(401);
  });

  test("rejects incorrect and malformed passwords without creating sessions", async () => {
    expect((await login("/api/auth/token", "incorrect"))?.status).toBe(401);
    for (const password of [null, 42, {}, ""])
      expect((await login("/api/auth/token", password))?.status).toBe(400);
    expect((await request("/api/auth/token", { method: "POST", body: "{" }))?.status).toBe(400);
    expect(db.query("SELECT count(*) AS count FROM sessions").get()).toEqual({ count: 0 });
  });

  test("rejects and cleans expired ISO sessions even earlier on the same day", async () => {
    const { cleanExpiredSessions } = await import("./auth");
    const expired = new Date(Date.now() - 1000).toISOString();
    db.query("INSERT INTO sessions (token, expires_at) VALUES (?, ?)").run("expired", expired);
    for (const headers of [
      new Headers({ Authorization: "Bearer expired" }),
      new Headers({ Cookie: "moor_session=expired" }),
    ]) {
      expect((await request("/api/server/drain", { headers }))?.status).toBe(401);
    }
    cleanExpiredSessions();
    expect(db.query("SELECT token FROM sessions WHERE token = 'expired'").get()).toBeNull();
  });

  test("password reset revokes CLI sessions", async () => {
    const res = await login();
    const { token } = TokenBody.parse(await requireResponse(res).json());
    const { checkPasswordReset } = await import("./auth");
    const previous = process.env.MOOR_RESET_PASSWORD;
    try {
      process.env.MOOR_RESET_PASSWORD = "replacement-test-password";
      checkPasswordReset();
      expect(
        (await request("/api/server/drain", { headers: { Authorization: `Bearer ${token}` } }))
          ?.status,
      ).toBe(401);
    } finally {
      if (previous === undefined) delete process.env.MOOR_RESET_PASSWORD;
      else process.env.MOOR_RESET_PASSWORD = previous;
    }
  });
  test("real CLI logs in, reads a protected route, and revokes its session", async () => {
    const directory = mkdtempSync(join(tmpdir(), "moor-auth-e2e-"));
    const http = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        return (await handleRequest(req, server)) ?? new Response(null, { status: 404 });
      },
    });
    async function cli(args: string[], input = "") {
      const child = Bun.spawn({
        cmd: [process.execPath, join(import.meta.dir, "../../packages/cli/src/index.ts"), ...args],
        env: {
          ...process.env,
          XDG_CONFIG_HOME: directory,
          MOOR_URL: undefined,
          MOOR_API_KEY: undefined,
        },
        stdin: new Blob([input]),
        stdout: "pipe",
        stderr: "pipe",
      });
      const [exitCode, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      return { exitCode, stdout, stderr };
    }
    try {
      const loginResult = await cli(
        ["login", http.url.origin, "--password-stdin"],
        "login-test-password\n",
      );
      expect(loginResult.exitCode).toBe(0);
      const path = join(directory, "moor/config.json");
      const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        !("apiKey" in parsed) ||
        typeof parsed.apiKey !== "string"
      ) {
        throw new Error("invalid config");
      }
      const config = { apiKey: parsed.apiKey };
      const { apiKey } = config;
      const result = await cli(["server", "drain", "status", "--json"]);
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toHaveProperty("active_work");
      expect((await cli(["logout"])).exitCode).toBe(0);
      expect(existsSync(path)).toBe(false);
      const rejected = await fetch(new URL("/api/server/drain", http.url), {
        headers: { Authorization: `Bearer ${apiKey}` },
      });
      expect(rejected.status).toBe(401);
    } finally {
      await http.stop(true);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("CLI and browser password attempts share the rate limit", async () => {
    await login();
    for (let i = 0; i < 5; i++) {
      expect((await login(i % 2 ? "/api/auth/login" : "/api/auth/token", "wrong"))?.status).toBe(
        401,
      );
    }
    expect((await login())?.status).toBe(429);
    expect((await login("/api/auth/login"))?.status).toBe(429);
    const clock = spyOn(Date, "now").mockReturnValue(Date.now() + 31_000);
    try {
      expect((await login())?.status).toBe(200);
    } finally {
      clock.mockRestore();
    }
  });
});
