import { describe, expect, expectTypeOf, test } from "bun:test";
import { createMoorApiClient, type FetchLike } from "./client";

async function expectRejectedMessage(promise: Promise<unknown>, expected: string): Promise<void> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof Error && error.message === expected) return;
    throw new Error(`Expected rejection ${expected}, got ${String(error)}`);
  }
  throw new Error(`Expected rejection ${expected}`);
}

describe("createMoorApiClient", () => {
  test("sends bearer auth and JSON headers", async () => {
    const calls: Array<{ input: string | URL | Request; init?: RequestInit }> = [];
    const mockFetch: FetchLike = async (input, init) => {
      calls.push({ input, init });
      return Response.json({ ok: true });
    };
    const client = createMoorApiClient({
      baseUrl: "https://moor.example/",
      apiKey: "secret",
      fetch: mockFetch,
    });

    const result = await client.post("/api/projects", { name: "app" });

    expect(result).toEqual({ ok: true });
    expect(calls).toHaveLength(1);
    const [call] = calls;
    if (!call) throw new Error("Expected one fetch call");
    expect(call.input).toBe("https://moor.example/api/projects");
    expect(call.init?.method).toBe("POST");
    expect(call.init?.body).toBe(JSON.stringify({ name: "app" }));
    const headers = new Headers(call.init?.headers);
    expect(headers.get("Authorization")).toBe("Bearer secret");
    expect(headers.get("Content-Type")).toBe("application/json");
    expect(headers.get("Accept")).toBe("application/json");
  });

  test("returns undefined for 204 responses", async () => {
    const client = createMoorApiClient({
      baseUrl: "https://moor.example",
      apiKey: "secret",
      fetch: async () => new Response(null, { status: 204 }),
    });

    expect(client.delete("/api/projects/1")).resolves.toBeUndefined();
  });

  test("returns parsed bodies as unknown without asserting their shape", async () => {
    const client = createMoorApiClient({
      baseUrl: "https://moor.example",
      apiKey: "secret",
      fetch: async () => Response.json(["not", "a", "project"]),
    });

    expectTypeOf(client.get).returns.resolves.toBeUnknown();
    expectTypeOf(client.post).returns.resolves.toBeUnknown();
    expectTypeOf(client.put).returns.resolves.toBeUnknown();
    expectTypeOf(client.delete).returns.resolves.toBeUnknown();
    expect(await client.get("/api/projects/1")).toEqual(["not", "a", "project"]);
  });

  test("turns JSON error bodies into MoorApiError", async () => {
    const client = createMoorApiClient({
      baseUrl: "https://moor.example",
      apiKey: "secret",
      fetch: async () => Response.json({ error: "bad api key" }, { status: 401 }),
    });

    await expectRejectedMessage(client.get("/api/projects"), "bad api key");
  });

  test("falls back to text error bodies", async () => {
    const client = createMoorApiClient({
      baseUrl: "https://moor.example",
      apiKey: "secret",
      fetch: async () => new Response("Project not found", { status: 404 }),
    });

    await expectRejectedMessage(client.get("/api/projects/99"), "Project not found");
  });
});
