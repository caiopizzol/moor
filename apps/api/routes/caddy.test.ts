process.env.MOOR_DB_PATH = ":memory:";

import { describe, expect, test } from "bun:test";

const { handleCaddy } = await import("./caddy");

async function dnsCheck(body: string): Promise<Response> {
  const req = new Request("http://localhost/api/dns-check", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
  const res = await handleCaddy(req, new URL(req.url));
  if (!res) throw new Error("handleCaddy returned null for POST /api/dns-check");
  return res;
}

describe("POST /api/dns-check body validation", () => {
  test("rejects a body that is not a JSON object", async () => {
    const res = await dnsCheck("null");
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "request body must be a JSON object" });
  });

  test("rejects a non-string domain", async () => {
    const res = await dnsCheck(JSON.stringify({ domain: 42 }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "domain must be a string" });
  });

  test("rejects a blank domain", async () => {
    const res = await dnsCheck(JSON.stringify({ domain: "  " }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "domain is required" });
  });
});
