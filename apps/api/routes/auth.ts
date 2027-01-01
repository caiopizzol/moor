import {
  buildClearCookie,
  buildSessionCookie,
  createSession,
  deleteSession,
  getSessionFromCookie,
  getBearerToken,
  isSetupComplete,
  validateSession,
  verifyPassword,
} from "../auth";
import { identifyLoginClient, startLoginAttempt } from "../login-limit";

export async function handleAuth(req: Request, url: URL, peer: string): Promise<Response | null> {
  if (!url.pathname.startsWith("/api/auth")) return null;

  if (url.pathname === "/api/auth/status" && req.method === "GET") {
    const token = getSessionFromCookie(req);
    const authenticated = token ? validateSession(token) : false;
    return Response.json({ authenticated });
  }

  const cliLogin = url.pathname === "/api/auth/token";
  if ((url.pathname === "/api/auth/login" || cliLogin) && req.method === "POST") {
    if (!isSetupComplete()) {
      return Response.json({ error: "Admin password not configured" }, { status: 503 });
    }
    const body: unknown = await req.json().catch(() => null);
    if (
      !body ||
      typeof body !== "object" ||
      !("password" in body) ||
      typeof body.password !== "string" ||
      !body.password
    ) {
      return Response.json({ error: "Password required" }, { status: 400 });
    }
    const attempt = startLoginAttempt(await identifyLoginClient(req, peer));
    if (!attempt.allowed) {
      const { retryAfterSeconds } = attempt;
      return Response.json(
        { error: `Too many attempts. Try again in ${retryAfterSeconds}s` },
        { status: 429, headers: { "Retry-After": String(retryAfterSeconds) } },
      );
    }
    const valid = await verifyPassword(body.password);
    if (!valid) return Response.json({ error: "Invalid password" }, { status: 401 });
    attempt.succeeded();
    const token = createSession(cliLogin ? 30 * 24 : undefined);
    if (cliLogin) return Response.json({ token }, { headers: { "Cache-Control": "no-store" } });
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Set-Cookie": buildSessionCookie(token, req),
      },
    });
  }

  if (url.pathname === "/api/auth/logout" && req.method === "POST") {
    const token = getBearerToken(req) ?? getSessionFromCookie(req);
    if (token) deleteSession(token);
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Set-Cookie": buildClearCookie(),
      },
    });
  }

  return null;
}
