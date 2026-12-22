import { afterEach, describe, expect, test } from "bun:test";
import { api } from "./src/lib/api";
import { ZodError } from "zod";

const originalFetch = globalThis.fetch;

async function expectValidationError(promise: Promise<unknown>): Promise<void> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ZodError);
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

  await expectValidationError(api.auth.status());
});

test("rejects malformed environment-variable responses before editor state can update", async () => {
  Object.assign(globalThis, {
    fetch: async () => Response.json([{ key: "TOKEN", value: 42 }]),
  });

  await expectValidationError(api.envs.list(7));
});

test("accepts a crash-looping project and its logs", async () => {
  const project = {
    id: 7,
    name: "app",
    github_url: null,
    docker_image: "nginx:alpine",
    branch: "main",
    dockerfile: "Dockerfile",
    image_tag: "nginx:alpine",
    container_id: "container-1",
    status: "running",
    domain: null,
    domain_port: null,
    restart_policy: "unless-stopped",
    memory_limit_mb: null,
    cpus: null,
    source_credential_id: null,
    command: null,
    entrypoint: null,
    live_status: "restarting",
    live_exit_code: 7,
    live_checked_at: "2026-12-22 09:00:00",
    live_error: null,
    created_at: "2026-12-22 08:00:00",
  };
  Object.assign(globalThis, {
    fetch: async (path: string) =>
      Response.json(
        path.includes("/logs") ? { logs: "missing config\n", state: "restarting" } : [project],
      ),
  });

  expect((await api.projects.list())[0]?.live_status).toBe("restarting");
  expect((await api.projects.logs(7)).state).toBe("restarting");
});
