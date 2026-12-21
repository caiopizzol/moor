import { afterEach, describe, expect, test } from "bun:test";
import { api } from "./src/lib/api";

const originalFetch = globalThis.fetch;

async function expectRejected(promise: Promise<unknown>): Promise<void> {
  try {
    await promise;
  } catch {
    return;
  }
  throw new Error("Expected promise to reject");
}

afterEach(() => {
  Object.assign(globalThis, { fetch: originalFetch });
});

describe("web projects API client", () => {
  test("delegates restart orchestration to one API request", async () => {
    const calls: Array<{ method: string; path: string }> = [];

    Object.assign(globalThis, {
      fetch: async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(
          typeof input === "string" || input instanceof URL ? input : input.url,
          "http://localhost",
        );
        calls.push({ method: init?.method ?? "GET", path: url.pathname });
        return Response.json({ message: "Container restarted" });
      },
    });

    await api.projects.restart(7);

    expect(calls).toEqual([{ method: "POST", path: "/api/projects/7/restart" }]);
  });
});

test("rejects malformed typed API responses", async () => {
  Object.assign(globalThis, {
    fetch: async () => Response.json({ authenticated: "yes" }),
  });

  await expectRejected(api.auth.status());
});

test("rejects malformed environment-variable responses before editor state can update", async () => {
  Object.assign(globalThis, {
    fetch: async () => Response.json([{ key: "TOKEN", value: 42 }]),
  });

  await expectRejected(api.envs.list(7));
});
