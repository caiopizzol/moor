import { describe, expect, test } from "bun:test";
import { resolveProjectFrom } from "./resolve-project";

function projectRow(id: number, name: string): Record<string, unknown> {
  return {
    id,
    name,
    status: "running",
    github_url: null,
    docker_image: "nginx:alpine",
    domain: null,
    branch: "main",
  };
}

function apiReturning(response: Response): { get: (path: string) => Promise<Response> } {
  return {
    get: async (path) => {
      if (path !== "/api/projects") throw new Error(`unexpected path ${path}`);
      return response;
    },
  };
}

describe("resolveProjectFrom", () => {
  test("prefers an exact name match over a project whose id equals the selector", async () => {
    const api = apiReturning(Response.json([projectRow(12, "api"), projectRow(3, "12")]));

    const project = await resolveProjectFrom(api, "12");

    expect(project.id).toBe(3);
    expect(project.name).toBe("12");
  });

  test("falls back to an id match when no project has that name", async () => {
    const api = apiReturning(Response.json([projectRow(12, "api"), projectRow(3, "web")]));

    const project = await resolveProjectFrom(api, "12");

    expect(project.id).toBe(12);
    expect(project.name).toBe("api");
    expect(project.branch).toBe("main");
  });

  test("matches a zero-padded numeric selector to the project id", async () => {
    const api = apiReturning(Response.json([projectRow(7, "api")]));

    const project = await resolveProjectFrom(api, "007");

    expect(project.id).toBe(7);
  });

  test("does not match an id selector beyond the safe integer range", async () => {
    const api = apiReturning(Response.json([projectRow(9007199254740992, "huge")]));

    const error = await resolveProjectFrom(api, "9007199254740993").then(
      () => null,
      (e: unknown) => e,
    );
    expect(error instanceof Error ? error.message : error).toBe(
      'Project "9007199254740993" not found',
    );
  });

  test("reports a missing project", async () => {
    const api = apiReturning(Response.json([projectRow(12, "api")]));

    expect(resolveProjectFrom(api, "nope")).rejects.toThrow('Project "nope" not found');
  });

  test("rejects a project list that is not an array of projects", async () => {
    expect(
      resolveProjectFrom(apiReturning(Response.json({ projects: [] })), "api"),
    ).rejects.toThrow("Failed to list projects: invalid response from /api/projects: body:");
    expect(resolveProjectFrom(apiReturning(Response.json([null])), "api")).rejects.toThrow(
      "Failed to list projects: invalid response from /api/projects: 0:",
    );
    expect(
      resolveProjectFrom(apiReturning(Response.json([{ id: "12", name: "api" }])), "api"),
    ).rejects.toThrow("Failed to list projects: invalid response from /api/projects: 0.id:");
  });

  test("reports a failed list request with its status", async () => {
    const api = apiReturning(new Response("nope", { status: 500 }));

    expect(resolveProjectFrom(api, "api")).rejects.toThrow("Failed to list projects: 500");
  });
});
