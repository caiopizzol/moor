import { describe, expect, expectTypeOf, test } from "bun:test";
import { createMoorApiClient, type FetchLike, MoorApiError } from "./client";

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("Expected promise to reject");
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

    const error = await rejection(client.get("/api/projects"));
    expect(error).toBeInstanceOf(MoorApiError);
    expect(error).toMatchObject({
      name: "MoorApiError",
      status: 401,
      message: "bad api key",
      body: JSON.stringify({ error: "bad api key" }),
    } satisfies Partial<MoorApiError>);
  });

  test("falls back to text error bodies", async () => {
    const client = createMoorApiClient({
      baseUrl: "https://moor.example",
      apiKey: "secret",
      fetch: async () => new Response("Project not found", { status: 404 }),
    });

    const error = await rejection(client.get("/api/projects/99"));
    expect(error).toBeInstanceOf(MoorApiError);
    expect(error).toMatchObject({
      status: 404,
      message: "Project not found",
      body: "Project not found",
    } satisfies Partial<MoorApiError>);
  });
});
