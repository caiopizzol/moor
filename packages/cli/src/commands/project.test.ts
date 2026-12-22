import { parseJsonUnknown } from "../test-json";
import { afterEach, describe, expect, test } from "bun:test";
import type { Project } from "../../../contract/src/index";
import { projectGetCommand, projectListCommand } from "./project";

const originalFetch = globalThis.fetch;
const originalMoorUrl = process.env.MOOR_URL;
const originalMoorApiKey = process.env.MOOR_API_KEY;

const project: Project = {
  id: 7,
  name: "api",
  github_url: null,
  docker_image: "ghcr.io/example/api:latest",
  branch: "main",
  dockerfile: "Dockerfile",
  image_tag: "moor-api:latest",
  container_id: "container-7",
  status: "running",
  domain: "api.example.com",
  domain_port: 3000,
  restart_policy: "unless-stopped",
  memory_limit_mb: null,
  cpus: null,
  source_credential_id: null,
  command: null,
  entrypoint: null,
  live_status: "running",
  live_exit_code: null,
  live_checked_at: "2026-09-04T12:00:00.000Z",
  live_error: null,
  created_at: "2026-09-04T11:00:00.000Z",
};

afterEach(() => {
  Object.assign(globalThis, { fetch: originalFetch });
  restoreEnv("MOOR_URL", originalMoorUrl);
  restoreEnv("MOOR_API_KEY", originalMoorApiKey);
});

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function captureOutput() {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    output: {
      stdout: (text: string) => stdout.push(text),
      stderr: (text: string) => stderr.push(text),
    },
  };
}

function configureClient(response: (url: URL) => Response): string[] {
  process.env.MOOR_URL = "https://moor.test";
  process.env.MOOR_API_KEY = "test-key";
  const paths: string[] = [];
  Object.assign(globalThis, {
    fetch: async (input: string | URL | Request): Promise<Response> => {
      const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
      paths.push(url.pathname);
      return response(url);
    },
  });
  return paths;
}

describe("project inspection commands", () => {
  test("lists projects as one JSON document", async () => {
    const paths = configureClient(() => Response.json([project]));
    const capture = captureOutput();

    const exitCode = await projectListCommand(["--json"], capture.output);

    expect(exitCode).toBe(0);
    expect(paths).toEqual(["/api/projects"]);
    expect(parseJsonUnknown(capture.stdout.join(""))).toEqual([project]);
    expect(capture.stderr).toEqual([]);
  });

  test("keeps the existing human project table", async () => {
    configureClient(() => Response.json([project]));
    const capture = captureOutput();

    const exitCode = await projectListCommand([], capture.output);

    expect(exitCode).toBe(0);
    expect(capture.stdout.join("")).toContain("NAME  STATUS");
    expect(capture.stdout.join("")).toContain("api   running");
  });

  test("human project table shows where an app answers on the server", async () => {
    const ports = [{ id: 1, project_id: 7, host_port: 81, container_port: 80, protocol: "tcp" }];
    configureClient(() => Response.json([{ ...project, ports }]));
    const capture = captureOutput();

    expect(await projectListCommand([], capture.output)).toBe(0);

    expect(capture.stdout.join("")).toContain("127.0.0.1:81");
  });

  test("human project table shows a crash loop instead of the recorded status", async () => {
    configureClient(() => Response.json([{ ...project, live_status: "restarting" }]));
    const capture = captureOutput();

    expect(await projectListCommand([], capture.output)).toBe(0);

    expect(capture.stdout.join("")).toContain("api   restarting");
  });

  test("human project table rejects rows with malformed display fields", async () => {
    for (const row of [
      { ...project, status: null },
      { ...project, docker_image: 42 },
      { ...project, github_url: ["repo"] },
      { ...project, domain: {} },
      { ...project, live_status: 1 },
    ]) {
      configureClient(() => Response.json([project, row]));
      const capture = captureOutput();

      const exitCode = await projectListCommand([], capture.output);

      expect(exitCode).toBe(1);
      expect(capture.stdout).toEqual([]);
      expect(capture.stderr).toEqual(["Error: Invalid project response\n"]);
    }
  });

  test("gets a numeric project ID and emits compact JSON", async () => {
    const paths = configureClient(() => Response.json([project]));
    const capture = captureOutput();

    const exitCode = await projectGetCommand(["7", "--json"], capture.output);

    expect(exitCode).toBe(0);
    expect(paths).toEqual(["/api/projects"]);
    expect(capture.stdout).toEqual([`${JSON.stringify(project)}\n`]);
    expect(capture.stderr).toEqual([]);
  });

  test("normalizes a zero-padded numeric project ID", async () => {
    configureClient(() => Response.json([project]));
    const capture = captureOutput();

    const exitCode = await projectGetCommand(["007", "--json"], capture.output);

    expect(exitCode).toBe(0);
    expect(parseJsonUnknown(capture.stdout.join(""))).toEqual(project);
  });

  test("resolves a project name from the list", async () => {
    const paths = configureClient(() => Response.json([project]));
    const capture = captureOutput();

    const exitCode = await projectGetCommand(["api", "--json"], capture.output);

    expect(exitCode).toBe(0);
    expect(paths).toEqual(["/api/projects"]);
    expect(parseJsonUnknown(capture.stdout.join(""))).toEqual(project);
  });

  test("prefers an exact numeric project name over the same project ID", async () => {
    const numericName = { ...project, id: 8, name: "7" };
    configureClient(() => Response.json([project, numericName]));
    const capture = captureOutput();

    const exitCode = await projectGetCommand(["7", "--json"], capture.output);

    expect(exitCode).toBe(0);
    expect(parseJsonUnknown(capture.stdout.join(""))).toEqual(numericName);
  });

  test("returns a structured not-found error for agents", async () => {
    configureClient(() => Response.json([]));
    const capture = captureOutput();

    const exitCode = await projectGetCommand(["missing", "--json"], capture.output);

    expect(exitCode).toBe(1);
    expect(capture.stdout).toEqual([]);
    expect(capture.stderr).toEqual(['{"error":"Project \\"missing\\" not found"}\n']);
  });

  test("preserves API errors and rejects extra arguments", async () => {
    configureClient(() => Response.json({ error: "Unavailable" }, { status: 503 }));
    const apiCapture = captureOutput();
    const argumentCapture = captureOutput();

    expect(await projectGetCommand(["7", "--json"], apiCapture.output)).toBe(1);
    expect(apiCapture.stderr).toEqual(['{"error":"Unavailable","status":503}\n']);
    expect(await projectGetCommand(["api", "extra", "--json"], argumentCapture.output)).toBe(1);
    expect(argumentCapture.stderr).toEqual(['{"error":"Unexpected argument: extra"}\n']);
  });
});
