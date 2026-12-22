import type { McpServer } from "@modelcontextprotocol/server";
import { describe, expect, test } from "bun:test";
import type { Project } from "../../../contract/src/index";
import { registerCleanupTools } from "./cleanup";
import type { SseReadResult, ToolContext } from "./context";
import { registerRegistryAndDnsTools, registerSourceCredentialTools } from "./credentials";
import { registerEnvTools, registerStorageTools } from "./env";
import { registerAsyncExecTools, registerExecTools } from "./exec";
import { registerProjectRemovalTools, registerProjectTools } from "./projects";
import { registerRunTools } from "./runs";
import { registerObservabilityTools, registerServerTools } from "./server";
import { registerUpdateTools } from "./update";

type Registrar = (this: void, server: McpServer, client: ToolContext) => void;
const projectRegistrar: Registrar = (server, client) => registerProjectTools(server, client);
const runRegistrar: Registrar = (server, client) => registerRunTools(server, client);
type ToolHandler = (input: unknown) => unknown;
type ToolDefinition = {
  inputSchema?: unknown;
  handler: ToolHandler;
};
type SafeParseResult =
  | { success: true; data: unknown }
  | { success: false; error: { issues?: Array<{ message: string }>; message: string } };
type SafeParsable = {
  safeParse(input: unknown): SafeParseResult;
};
type ApiMethod = "GET" | "POST" | "PUT" | "DELETE";
type ApiCall = {
  method: ApiMethod;
  path: string;
  body?: unknown;
};
type ApiResponder = (body: unknown) => Response | Promise<Response>;

class TestMcpServer {
  readonly tools = new Map<string, ToolDefinition>();

  registerTool(name: string, config: { inputSchema?: unknown }, handler: ToolHandler): void {
    this.tools.set(name, {
      inputSchema: config.inputSchema,
      handler,
    });
  }

  async call(name: string, input: Record<string, unknown> = {}): Promise<unknown> {
    const tool = this.tools.get(name);
    if (!tool) throw new Error(`Tool not registered: ${name}`);
    const parsed = parseInput(tool.inputSchema, input);
    return await tool.handler(parsed);
  }
}

class MockApi {
  readonly calls: ApiCall[] = [];
  private readonly responders = new Map<string, ApiResponder>();

  readonly apiResponse: ToolContext["apiResponse"] = {
    get: (path) => this.request("GET", path),
    post: (path, body) => this.request("POST", path, body),
    put: (path, body) => this.request("PUT", path, body),
    delete: (path) => this.request("DELETE", path),
  };

  on(method: ApiMethod, path: string, responder: ApiResponder): void {
    this.responders.set(routeKey(method, path), responder);
  }

  async request(method: ApiMethod, path: string, body?: unknown): Promise<Response> {
    this.calls.push(body === undefined ? { method, path } : { method, path, body });
    const responder = this.responders.get(routeKey(method, path));
    if (!responder) throw new Error(`No mock response for ${method} ${path}`);
    return await responder(body);
  }
}

function routeKey(method: ApiMethod, path: string): string {
  return `${method} ${path}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSafeParsable(value: unknown): value is SafeParsable {
  return isRecord(value) && typeof value.safeParse === "function";
}

function parseInput(schema: unknown, input: unknown): unknown {
  if (schema === undefined) return input;
  if (!isSafeParsable(schema)) throw new Error("Unsupported tool input schema in test");
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  const issueText = result.error.issues?.map((issue) => issue.message).join("; ");
  throw new Error(issueText || result.error.message);
}

function json(body: unknown, init?: ResponseInit): Response {
  return Response.json(body, init);
}

function errorJson(message: string, status = 400): Response {
  return json({ error: message }, { status });
}

async function readErrorMessage(res: Response): Promise<string> {
  const text = await res.text();
  if (!text) return `HTTP ${res.status}`;
  try {
    const parsed: unknown = JSON.parse(text);
    if (isRecord(parsed) && "error" in parsed) {
      const error = parsed.error;
      return typeof error === "string" ? error : JSON.stringify(error);
    }
  } catch {
    return text;
  }
  return text;
}

function projectFixture(overrides: Partial<Project> = {}): Project {
  return {
    id: 7,
    name: "app",
    github_url: "https://github.com/owner/app",
    docker_image: null,
    branch: "main",
    dockerfile: "Dockerfile",
    image_tag: "moor-app:latest",
    container_id: "abc123",
    status: "running",
    domain: "app.example.com",
    domain_port: 3000,
    restart_policy: "unless-stopped",
    memory_limit_mb: null,
    cpus: null,
    source_credential_id: null,
    command: null,
    entrypoint: null,
    live_status: "running",
    live_exit_code: null,
    live_checked_at: "2026-07-06T12:00:00Z",
    live_error: null,
    created_at: "2026-07-06T11:00:00Z",
    ...overrides,
  };
}

function createHarness(
  register: Registrar,
  options: {
    projects?: Project[];
    resolveError?: Error;
    sse?: SseReadResult;
  } = {},
): { api: MockApi; server: TestMcpServer; setSse: (result: SseReadResult) => void } {
  const api = new MockApi();
  const server = new TestMcpServer();
  const projects = options.projects ?? [projectFixture()];
  let sseResult = options.sse ?? { logs: "" };

  const client: ToolContext = {
    apiResponse: api.apiResponse,
    resolveProject: async (name) => {
      if (options.resolveError) throw options.resolveError;
      const match = projects.find((p) => p.name === name || String(p.id) === name);
      if (!match) throw new Error(`Project "${name}" not found`);
      return match;
    },
    readErrorMessage,
    readSSE: async () => sseResult,
  };

  Reflect.apply(register, undefined, [server, client]);
  return {
    api,
    server,
    setSse: (result) => {
      sseResult = result;
    },
  };
}

function toolText(result: unknown): string {
  if (!isRecord(result) || !Array.isArray(result.content)) {
    throw new Error("Tool result did not include content");
  }
  const first: unknown = result.content[0];
  if (!isRecord(first) || first.type !== "text" || typeof first.text !== "string") {
    throw new Error("Tool result did not include text content");
  }
  return first.text;
}

function isErrorResult(result: unknown): boolean {
  return isRecord(result) && result.isError === true;
}

function structuredContent(result: unknown): unknown {
  if (!isRecord(result)) return undefined;
  return result.structuredContent;
}

describe("project tools", () => {
  test("moor_status renders a compact project list", async () => {
    const { api, server } = createHarness((server, client) => registerProjectTools(server, client));
    api.on("GET", "/api/projects", () =>
      json([
        projectFixture({
          name: "app",
          docker_image: "ghcr.io/acme/app:latest",
          github_url: null,
          live_status: "error",
          live_exit_code: 137,
          live_error: "container missing",
          ports: [{ id: 1, project_id: 7, host_port: 81, container_port: 80, protocol: "tcp" }],
        }),
      ]),
    );

    const result = await server.call("moor_status");
    const summaryValue: unknown = JSON.parse(toolText(result));
    if (!Array.isArray(summaryValue)) throw new Error("expected summary array");
    const summary = summaryValue.filter(isRecord);

    expect(summary).toEqual([
      {
        name: "app",
        status: "running",
        live_status: "error",
        live_exit_code: 137,
        live_checked_at: "2026-07-06T12:00:00Z",
        live_error: "container missing",
        source: "ghcr.io/acme/app:latest",
        domain: "app.example.com",
        server_addresses: ["127.0.0.1:81"],
      },
    ]);
  });

  test("moor_deploy_preflight approves a new Docker image without side effects", async () => {
    const { api, server } = createHarness(registerProjectTools);
    api.on("POST", "/api/deploy/preflight", (body) => {
      expect(body).toEqual({
        name: "new-app",
        docker_image: "nginx:alpine",
        update_existing: false,
      });
      return json({
        ready: true,
        action: "create",
        project_name: "new-app",
        project_id: null,
        checks: [
          { name: "request", ok: true },
          { name: "project", ok: true, action: "create" },
          { name: "source", ok: true, kind: "docker_image", image: "nginx:alpine" },
        ],
        blockers: [],
        next_action: "Call moor_deploy with update_existing=false.",
      });
    });

    const result = await server.call("moor_deploy_preflight", {
      name: "new-app",
      docker_image: "nginx:alpine",
    });

    expect(isErrorResult(result)).toBe(false);
    expect(structuredContent(result)).toMatchObject({
      ready: true,
      action: "create",
      project_name: "new-app",
      blockers: [],
    });
    expect(toolText(result)).toContain("Deployment ready: new-app (create)");
    expect(api.calls).toEqual([
      {
        method: "POST",
        path: "/api/deploy/preflight",
        body: { name: "new-app", docker_image: "nginx:alpine", update_existing: false },
      },
    ]);
  });

  test("preflight forwards the requested domain and save-only setting and renders local blockers", async () => {
    const { api, server } = createHarness(registerProjectTools);
    const input = {
      name: "private-app",
      github_url: "https://github.com/acme/private-app",
      domain: "app.test",
      source_credential_id: 42,
      run: false,
    };
    api.on("POST", "/api/deploy/preflight", (body) => {
      expect(body).toEqual({ ...input, update_existing: false });
      return json({
        ready: false,
        action: "create",
        project_name: input.name,
        project_id: null,
        checks: [{ name: "source", ok: false, code: "credential_not_found" }],
        blockers: [
          {
            code: "credential_not_found",
            message: "Source credential 42 was not found.",
            source_credential_id: 42,
          },
        ],
        next_action: "Source credential 42 was not found.",
      });
    });
    const result = await server.call("moor_deploy_preflight", input);
    expect(isErrorResult(result)).toBe(true);
    expect(structuredContent(result)).toMatchObject({
      ready: false,
      blockers: [{ code: "credential_not_found", source_credential_id: 42 }],
    });
    expect(toolText(result)).toContain("Source credential 42 was not found.");
    expect(api.calls).toHaveLength(1);
  });

  test("preflight says when it could not check the repository", async () => {
    const { api, server } = createHarness(registerProjectTools);
    api.on("POST", "/api/deploy/preflight", () =>
      json({
        ready: true,
        action: "create",
        project_name: "app",
        project_id: null,
        checks: [{ name: "repository", ok: true, message: "Could not reach the repository." }],
        blockers: [],
        next_action: "Call moor_deploy with update_existing=false.",
      }),
    );

    const result = await server.call("moor_deploy_preflight", {
      name: "app",
      github_url: "https://github.com/acme/app",
    });

    expect(toolText(result)).toContain("repository: Could not reach the repository.");
  });

  test("moor_deploy_preflight blocks an existing project unless update is explicit", async () => {
    const { api, server } = createHarness(registerProjectTools);
    api.on("POST", "/api/deploy/preflight", (body) => {
      expect(body).toEqual({ name: "app", docker_image: "nginx:alpine", update_existing: false });
      return json({
        ready: false,
        action: "update",
        project_name: "app",
        project_id: 7,
        checks: [
          { name: "request", ok: true },
          { name: "project", ok: false, code: "project_exists", project_id: 7 },
          { name: "source", ok: true, kind: "docker_image", image: "nginx:alpine" },
        ],
        next_action: 'Project "app" already exists. Pass update_existing: true to update it.',
        blockers: [
          {
            code: "project_exists",
            message: 'Project "app" already exists. Pass update_existing: true to update it.',
            project_id: 7,
          },
        ],
      });
    });

    const result = await server.call("moor_deploy_preflight", {
      name: "app",
      docker_image: "nginx:alpine",
    });

    expect(isErrorResult(result)).toBe(true);
    expect(structuredContent(result)).toMatchObject({
      ready: false,
      action: "update",
      project_id: 7,
      blockers: [{ code: "project_exists", project_id: 7 }],
    });
    expect(api.calls).toEqual([
      {
        method: "POST",
        path: "/api/deploy/preflight",
        body: { name: "app", docker_image: "nginx:alpine", update_existing: false },
      },
    ]);
  });

  test("moor_deploy_preflight approves a checked private source and explicit update", async () => {
    const { api, server } = createHarness(registerProjectTools);
    api.on("POST", "/api/deploy/preflight", (body) => {
      expect(body).toEqual({
        name: "private-app",
        github_url: "https://github.com/acme/private-app",
        branch: "main",
        source_credential_id: 8,
        update_existing: true,
      });
      return json({
        ready: true,
        action: "update",
        project_name: "private-app",
        project_id: 12,
        checks: [
          { name: "request", ok: true },
          { name: "project", ok: true, action: "update", project_id: 12 },
          {
            name: "source",
            ok: true,
            kind: "github",
            hostname: "github.com",
            source_credential_id: 8,
          },
        ],
        blockers: [],
        next_action: "Call moor_deploy with update_existing=true.",
      });
    });

    const result = await server.call("moor_deploy_preflight", {
      name: "private-app",
      github_url: "https://github.com/acme/private-app",
      branch: "main",
      source_credential_id: 8,
      update_existing: true,
    });

    expect(isErrorResult(result)).toBe(false);
    expect(structuredContent(result)).toMatchObject({
      ready: true,
      action: "update",
      project_id: 12,
      blockers: [],
    });
    expect(toolText(result)).toContain("Call moor_deploy with update_existing=true");
  });

  test("moor_deploy validates names before making API calls", async () => {
    const { api, server } = createHarness(registerProjectTools);

    await Promise.resolve(
      expect(
        server.call("moor_deploy", { name: "-bad", docker_image: "nginx:alpine" }),
      ).rejects.toThrow("name must start alphanumeric"),
    );
    expect(api.calls).toHaveLength(0);
  });

  test("moor_deploy rejects non-repo GitHub URLs before side effects", async () => {
    const { api, server } = createHarness((server, client) => registerProjectTools(server, client));
    api.on("POST", "/api/deploy", () =>
      errorJson('github_url must point to /owner/repo; got "/owner/repo/tree/main"'),
    );

    await Promise.resolve(
      expect(
        server.call("moor_deploy", {
          name: "app",
          github_url: "https://github.com/owner/repo/tree/main",
        }),
      ).rejects.toThrow("github_url must point to /owner/repo"),
    );
    expect(api.calls).toEqual([
      {
        method: "POST",
        path: "/api/deploy",
        body: {
          name: "app",
          github_url: "https://github.com/owner/repo/tree/main",
          run: true,
          update_existing: false,
        },
      },
    ]);
  });

  test("moor_deploy delegates domain normalization and create errors to the API", async () => {
    const { api, server } = createHarness((server, client) => registerProjectTools(server, client));
    api.on("POST", "/api/deploy", () => errorJson("[create] domain already routed", 409));

    await Promise.resolve(
      expect(
        server.call("moor_deploy", {
          name: "app",
          docker_image: "nginx:alpine",
          domain: " App.Example.COM ",
        }),
      ).rejects.toThrow("[create] domain already routed"),
    );

    expect(api.calls).toEqual([
      {
        method: "POST",
        path: "/api/deploy",
        body: {
          name: "app",
          docker_image: "nginx:alpine",
          domain: " App.Example.COM ",
          run: true,
          update_existing: false,
        },
      },
    ]);
  });

  test("moor_deploy surfaces tagged pre-stream run failures from the API", async () => {
    const { api, server } = createHarness((server, client) => registerProjectTools(server, client));
    api.on("POST", "/api/deploy", () =>
      json(
        {
          ok: false,
          code: "credential_not_active",
          source_credential_id: 42,
          state: "failed",
          error:
            '[run] {"ok":false,"code":"credential_not_active","source_credential_id":42,"state":"failed"}',
        },
        { status: 400 },
      ),
    );

    const result = await server.call("moor_deploy", {
      name: "app",
      github_url: "https://github.com/owner/app",
      source_credential_id: 42,
    });
    expect(isErrorResult(result)).toBe(true);
    expect(toolText(result)).toContain("deploy failed: code=credential_not_active");
    expect(structuredContent(result)).toMatchObject({
      code: "credential_not_active",
      source_credential_id: 42,
      state: "failed",
    });
    expect(api.calls).toHaveLength(1);
  });

  test("moor_deploy renders create plus run output", async () => {
    const { api, server, setSse } = createHarness(projectRegistrar);
    setSse({
      logs: "pull complete\nstarted\n",
      run: { run_id: 42, project_id: 10, status: "running" },
      deploy: {
        action: "created",
        project_id: 10,
        project_name: "app",
        env_keys: [],
        run: true,
        env_changes_pending_restart: false,
      },
    });
    api.on("POST", "/api/deploy", () => new Response("event: deploy\n"));

    const result = await server.call("moor_deploy", {
      name: "app",
      docker_image: "nginx:alpine",
    });

    expect(toolText(result)).toMatchSnapshot();
    expect(structuredContent(result)).toEqual({
      success: true,
      action: "created",
      project_id: 10,
      project_name: "app",
      env_keys: [],
      run: true,
      env_changes_pending_restart: false,
      run_id: 42,
    });
    expect(api.calls).toEqual([
      {
        method: "POST",
        path: "/api/deploy",
        body: {
          name: "app",
          docker_image: "nginx:alpine",
          run: true,
          update_existing: false,
        },
      },
    ]);
  });

  test("moor_deploy saves and clears settings without running", async () => {
    const { api, server, setSse } = createHarness(projectRegistrar);
    setSse({
      logs: "",
      deploy: {
        action: "updated",
        project_id: 7,
        project_name: "app",
        env_keys: [],
        run: false,
        env_changes_pending_restart: false,
      },
    });
    api.on("POST", "/api/deploy", () => new Response("event: deploy\n"));
    const input = {
      name: "app",
      domain: "",
      memory_limit_mb: null,
      cpus: null,
      source_credential_id: null,
      command: null,
      entrypoint: [],
      run: false,
      update_existing: true,
    };

    const result = await server.call("moor_deploy", input);

    expect(api.calls).toEqual([{ method: "POST", path: "/api/deploy", body: input }]);
    expect(toolText(result)).toBe("Updated project app (id=7).");
    expect(structuredContent(result)).toMatchObject({ action: "updated", run: false });
  });

  test("moor_deploy preserves structured run failures from the API stream", async () => {
    const { api, server, setSse } = createHarness(projectRegistrar);
    setSse({
      logs: "clone failed\n",
      structuredError: {
        code: "source_credential_required",
        message: "private repo requires a credential",
      },
      deploy: {
        action: "updated",
        project_id: 7,
        project_name: "app",
        env_keys: [],
        run: true,
        env_changes_pending_restart: false,
      },
    });
    api.on("POST", "/api/deploy", () => new Response("event: deploy\n"));

    const result = await server.call("moor_deploy", {
      name: "app",
      github_url: "https://github.com/owner/app",
      update_existing: true,
    });

    expect(isErrorResult(result)).toBe(true);
    expect(toolText(result)).toContain(
      "Failed: code=source_credential_required message=private repo requires a credential",
    );
    expect(structuredContent(result)).toEqual({
      code: "source_credential_required",
      message: "private repo requires a credential",
      project_id: 7,
    });
    expect(api.calls).toHaveLength(1);
  });

  test("moor_deploy can return as soon as the run id is available", async () => {
    const { api, server, setSse } = createHarness(registerProjectTools);
    setSse({
      logs: "",
      deploy: {
        action: "created",
        project_id: 10,
        project_name: "app",
        env_keys: [],
        run: true,
        env_changes_pending_restart: false,
      },
      run: { run_id: 42, project_id: 10, status: "running" },
    });
    api.on("POST", "/api/deploy", () => new Response("event: deploy\n"));

    const result = await server.call("moor_deploy", {
      name: "app",
      docker_image: "nginx:alpine",
      wait: false,
    });

    expect(toolText(result)).toContain("Deployment accepted as run 42");
    expect(structuredContent(result)).toEqual({
      success: true,
      action: "created",
      project_id: 10,
      project_name: "app",
      env_keys: [],
      run: true,
      env_changes_pending_restart: false,
      run_id: 42,
      waited: false,
    });
  });

  test("moor_deploy parses the API's non-blocking 202 response", async () => {
    const { api, server } = createHarness(registerProjectTools);
    api.on("POST", "/api/deploy", () =>
      json(
        {
          action: "created",
          project_id: 10,
          project_name: "app",
          env_keys: [],
          run: true,
          env_changes_pending_restart: false,
          run_id: 42,
          status: "running",
        },
        { status: 202 },
      ),
    );

    const result = await server.call("moor_deploy", {
      name: "app",
      docker_image: "nginx:alpine",
      wait: false,
    });

    expect(toolText(result)).toContain("Deployment accepted as run 42");
    expect(structuredContent(result)).toMatchObject({ run_id: 42, waited: false });
  });

  test("agent smoke loop deploys asynchronously and polls the same run", async () => {
    const { api, server } = createHarness((mcp, client) => {
      registerProjectTools(mcp, client);
      registerRunTools(mcp, client);
    });
    api.on("POST", "/api/deploy", () =>
      json(
        {
          action: "created",
          project_id: 10,
          project_name: "app",
          env_keys: [],
          run: true,
          env_changes_pending_restart: false,
          run_id: 42,
          status: "running",
        },
        { status: 202 },
      ),
    );
    api.on("GET", "/api/runs/42", () =>
      json({
        id: 42,
        project_id: 10,
        cron_id: null,
        started_at: "2026-12-21T18:00:00Z",
        finished_at: "2026-12-21T18:00:03Z",
        exit_code: 0,
        stdout: "container started\n",
        stderr: "",
        duration_ms: 3000,
      }),
    );

    const accepted = await server.call("moor_deploy", {
      name: "app",
      docker_image: "nginx:alpine",
      wait: false,
    });
    const inspected = await server.call("moor_run_get", { run_id: 42 });

    expect(toolText(accepted)).toContain("Deployment accepted as run 42");
    expect(toolText(inspected)).toContain("deploy success");
    expect(toolText(inspected)).toContain("container started");
    expect(api.calls.map(({ method, path }) => `${method} ${path}`)).toEqual([
      "POST /api/deploy",
      "GET /api/runs/42",
    ]);
  });
});

describe("project removal tools", () => {
  test("moor_project_delete sends nothing when confirm_name does not match", async () => {
    const { api, server } = createHarness(registerProjectRemovalTools);

    await Promise.resolve(
      expect(
        server.call("moor_project_delete", { project: "7", confirm_name: "other" }),
      ).rejects.toThrow("Refusing to delete"),
    );
    expect(api.calls).toEqual([]);
  });

  test("moor_project_delete keeps volumes unless purge_volumes is set", async () => {
    const { api, server } = createHarness(registerProjectRemovalTools);
    api.on("DELETE", "/api/projects/7", () => new Response(null, { status: 204 }));
    api.on("DELETE", "/api/projects/7?purge_volumes=true", () =>
      json({ ok: true, project_deleted: true, volumes_purged: 2 }),
    );

    const kept = await server.call("moor_project_delete", { project: "app", confirm_name: "app" });
    const purged = await server.call("moor_project_delete", {
      project: "app",
      confirm_name: "app",
      purge_volumes: true,
    });

    expect(api.calls.map((call) => call.path)).toEqual([
      "/api/projects/7",
      "/api/projects/7?purge_volumes=true",
    ]);
    expect(toolText(kept)).not.toContain("Purged");
    expect(toolText(purged)).toContain("Purged 2 Docker volume(s)");
  });

  test.each([
    ["kept", 502, { error: "busy" }, "Deleting project app (id=7) did not complete: busy"],
    [
      "deleted with cleanup failures",
      500,
      { ok: false, project_deleted: true, message: "Caddy reload failed" },
      "Project app (id=7) is deleted, so do not delete it again. Cleanup failed: Caddy reload failed",
    ],
  ])("moor_project_delete reports a project that was %s", async (_state, status, body, detail) => {
    const { api, server } = createHarness(registerProjectRemovalTools);
    api.on("DELETE", "/api/projects/7", () => json(body, { status }));

    await Promise.resolve(
      expect(
        server.call("moor_project_delete", { project: "app", confirm_name: "app" }),
      ).rejects.toThrow(detail),
    );
  });
});

describe("run and log tools", () => {
  test("moor_logs distinguishes projects with no container", async () => {
    const { api, server } = createHarness((server, client) => registerRunTools(server, client));
    api.on("GET", "/api/projects/7/logs?tail=100", () => json({ logs: "", state: "no_container" }));

    const result = await server.call("moor_logs", { project: "app" });

    expect(toolText(result)).toBe("(project hasn't been started yet \u2014 no container)");
  });

  test("moor_logs tells the agent when the app is crash looping", async () => {
    const { api, server } = createHarness((server, client) => registerRunTools(server, client));
    api.on("GET", "/api/projects/7/logs?tail=100", () =>
      json({ logs: "missing DATABASE_URL", state: "restarting" }),
    );

    const result = await server.call("moor_logs", { project: "app" });

    expect(toolText(result)).toContain("missing DATABASE_URL");
    expect(toolText(result)).toContain("if this persists, it is crash looping");
  });

  test("moor_logs surfaces API error JSON and Docker 502 details", async () => {
    const { api, server } = createHarness((server, client) => registerRunTools(server, client));
    api.on("GET", "/api/projects/7/logs?tail=25", () => errorJson("container inspect failed", 500));
    api.on("GET", "/api/projects/7/logs?tail=50", () => errorJson("daemon unavailable", 502));

    await Promise.resolve(
      expect(server.call("moor_logs", { project: "app", lines: 25 })).rejects.toThrow(
        "Failed: 500 container inspect failed",
      ),
    );
    await Promise.resolve(
      expect(server.call("moor_logs", { project: "app", lines: 50 })).rejects.toThrow(
        "Docker error: daemon unavailable",
      ),
    );
  });

  test("moor_rebuild surfaces pre-stream run errors", async () => {
    const { api, server } = createHarness((server, client) => registerRunTools(server, client));
    api.on("POST", "/api/projects/7/run?nocache=true", () => errorJson("drain mode active", 503));

    await Promise.resolve(
      expect(server.call("moor_rebuild", { project: "app", no_cache: true })).rejects.toThrow(
        "[run] drain mode active",
      ),
    );
  });

  test("a completed rebuild reports its run id without replaying the start status", async () => {
    const { api, server, setSse } = createHarness(registerRunTools);
    api.on("POST", "/api/projects/7/run", () => new Response("event: run\n"));
    setSse({ logs: "Built", run: { run_id: 42, project_id: 7, status: "running" } });
    const result = await server.call("moor_rebuild", { project: "app" });
    expect(toolText(result)).toContain("run_id=42");
    expect(toolText(result)).not.toContain("running");
    expect(structuredContent(result)).toEqual({ run_id: 42 });
  });

  test("moor_rebuild parses the API's non-blocking 202 response", async () => {
    const { api, server } = createHarness(registerRunTools);
    api.on("POST", "/api/projects/7/run?wait=false", () =>
      json({ run_id: 42, project_id: 7, status: "running" }, { status: 202 }),
    );

    const result = await server.call("moor_rebuild", { project: "app", wait: false });
    expect(toolText(result)).toContain("Deployment accepted as run 42");
    expect(structuredContent(result)).toEqual({ run_id: 42, project_id: 7, status: "running" });
  });

  test("moor_rebuild returns structured build failures as tool errors", async () => {
    const { api, server, setSse } = createHarness(runRegistrar);
    setSse({
      logs: "clone failed\n",
      structuredError: {
        code: "source_credential_required",
        message: "private repo requires a credential",
      },
    });
    api.on("POST", "/api/projects/7/run", () => new Response("event: log\n"));

    const result = await server.call("moor_rebuild", { project: "app" });

    expect(isErrorResult(result)).toBe(true);
    expect(toolText(result)).toBe(
      "rebuild failed: code=source_credential_required message=private repo requires a credential",
    );
    expect(structuredContent(result)).toEqual({
      code: "source_credential_required",
      message: "private repo requires a credential",
    });
  });

  test("moor_restart delegates restart orchestration to the API", async () => {
    const { api, server } = createHarness((server, client) => registerRunTools(server, client));
    api.on("POST", "/api/projects/7/restart", () => json({ message: "Container restarted" }));

    const result = await server.call("moor_restart", { project: "app" });

    expect(toolText(result)).toBe("app restarted.");
    expect(api.calls).toEqual([{ method: "POST", path: "/api/projects/7/restart" }]);
  });

  test("moor_stop stops the app without deleting it", async () => {
    const { api, server } = createHarness((server, client) => registerRunTools(server, client));
    api.on("POST", "/api/projects/7/stop", () => json({ message: "Container stopped" }));

    const result = await server.call("moor_stop", { project: "app" });

    expect(toolText(result)).toBe("app stopped. Start it again with moor_restart.");
    expect(api.calls).toEqual([{ method: "POST", path: "/api/projects/7/stop" }]);
  });

  test("moor_stop reports a stop that Docker refused", async () => {
    const { api, server } = createHarness((server, client) => registerRunTools(server, client));
    api.on("POST", "/api/projects/7/stop", () => errorJson("Container stop failed (500)", 500));

    await Promise.resolve(
      expect(server.call("moor_stop", { project: "app" })).rejects.toThrow(
        "Failed to stop: Container stop failed (500)",
      ),
    );
  });

  test("moor_runs renders compact run list rows", async () => {
    const { api, server } = createHarness((server, client) => registerRunTools(server, client));
    api.on("GET", "/api/projects/7/runs?include_output=false&page=2", () =>
      json({
        total: 22,
        runs: [
          {
            id: 55,
            cron_id: 3,
            cron_name: "nightly",
            cron_command: "bun run job",
            started_at: "2026-07-06T12:00:00Z",
            finished_at: null,
            exit_code: null,
            duration_ms: null,
            stdout_bytes: 10,
            stderr_bytes: 0,
            stdout_total_bytes: 4096,
            stderr_total_bytes: 0,
          },
          {
            id: 54,
            cron_id: null,
            cron_name: null,
            cron_command: null,
            started_at: "2026-07-06T11:00:00Z",
            finished_at: "2026-07-06T11:01:05Z",
            exit_code: 1,
            duration_ms: 65_000,
            stdout_bytes: 4,
            stderr_bytes: 9,
          },
        ],
      }),
    );

    const result = await server.call("moor_runs", { project: "app", page: 2 });

    expect(toolText(result)).toBe(
      [
        "app: 2 run(s) on page 2, 22 total. Use moor_run_get(run_id) for stored output (deploy rows are tail-truncated; total bytes shown below).",
        'id=55 cron(nightly) running dur=\u2014 stdout=4096B stderr=0B started=2026-07-06T12:00:00Z cmd="bun run job"',
        "id=54 deploy failed exit=1 dur=1m5s stdout=4B stderr=9B started=2026-07-06T11:00:00Z",
      ].join("\n"),
    );
  });

  test("moor_run_get renders detail metadata and tail-truncated streams", async () => {
    const { api, server } = createHarness((server, client) => registerRunTools(server, client));
    api.on("GET", "/api/runs/55", () =>
      json({
        id: 55,
        cron_id: null,
        cron_name: null,
        cron_command: null,
        started_at: "2026-07-06T12:00:00Z",
        finished_at: "2026-07-06T12:00:03Z",
        exit_code: 0,
        duration_ms: 3000,
        stdout: "0123456789",
        stderr: "abc",
        stdout_total_bytes: 20,
        stderr_total_bytes: 3,
      }),
    );

    const result = await server.call("moor_run_get", { run_id: 55, tail_bytes: 4 });
    const text = toolText(result);

    expect(text).toContain("run_id=55 deploy success exit_code=0 duration=3s");
    expect(text).toContain("started_at: 2026-07-06T12:00:00Z");
    expect(text).toContain(
      "stdout (showing last 4 chars of 10 stored bytes; 20 total bytes seen):\n6789",
    );
    expect(text).toContain("stderr:\nabc");
  });

  test("moor_run_get does not call a deleted cron's run a deployment", async () => {
    const { api, server } = createHarness((server, client) => registerRunTools(server, client));
    api.on("GET", "/api/runs/56", () =>
      json({
        id: 56,
        kind: "cron",
        cron_id: null,
        cron_name: null,
        started_at: "2026-07-06T12:00:00Z",
        finished_at: "2026-07-06T12:00:03Z",
        exit_code: 0,
        duration_ms: 3000,
        stdout: "",
        stderr: "",
      }),
    );

    const result = await server.call("moor_run_get", { run_id: 56 });

    expect(toolText(result)).toContain("run_id=56 cron success");
  });
});

describe("exec tools", () => {
  test("moor_exec requires a command", async () => {
    const { server } = createHarness(registerExecTools);

    await Promise.resolve(
      expect(server.call("moor_exec", { project: "app" })).rejects.toThrow("expected string"),
    );
  });

  test("moor_exec sends timeout_ms only when provided and formats output", async () => {
    const { api, server } = createHarness(registerExecTools);
    api.on("POST", "/api/projects/7/exec", () =>
      json({ exitCode: 2, stdout: "out\n", stderr: "err\n" }),
    );

    const result = await server.call("moor_exec", {
      project: "app",
      command: "false",
      timeout_ms: 2000,
    });

    expect(api.calls[0]).toEqual({
      method: "POST",
      path: "/api/projects/7/exec",
      body: { command: "false", timeout_ms: 2000 },
    });
    expect(toolText(result)).toBe("out\n\n[stderr] err\n\n[exit code: 2]");
  });

  test("moor_exec surfaces API error JSON and timeout kill details", async () => {
    const { api, server } = createHarness(registerExecTools);
    api.on("POST", "/api/projects/7/exec", (body) => {
      if (isRecord(body) && body.command === "sleep 10") {
        return json(
          {
            timeout_ms: 1000,
            killed: true,
            killed_pid: "42",
            live_remaining: 0,
            message: "timed out",
          },
          { status: 504 },
        );
      }
      return errorJson("container is not running", 409);
    });

    await Promise.resolve(
      expect(server.call("moor_exec", { project: "app", command: "pwd" })).rejects.toThrow(
        "Failed: container is not running",
      ),
    );
    await Promise.resolve(
      expect(
        server.call("moor_exec", { project: "app", command: "sleep 10", timeout_ms: 1000 }),
      ).rejects.toThrow("Exec timed out after 1000ms. Process tree terminated"),
    );
  });

  test("moor_exec_stop reports non-OK responses through the API error message", async () => {
    const { api, server } = createHarness(registerAsyncExecTools);
    api.on("POST", "/api/exec/3/stop", () => errorJson("Unauthorized", 401));

    await Promise.resolve(
      expect(server.call("moor_exec_stop", { run_id: 3 })).rejects.toThrow(
        "Failed to stop run_id 3: Unauthorized",
      ),
    );
  });

  test("moor_exec_stop renders the stop result carried by a 409 body", async () => {
    const { api, server } = createHarness(registerAsyncExecTools);
    api.on("POST", "/api/exec/3/stop", () =>
      json(
        {
          ok: false,
          state: "not_running",
          killed_pid: null,
          live_remaining: 0,
          message: "run 3 is in state 'exited', not running",
        },
        { status: 409 },
      ),
    );

    expect(toolText(await server.call("moor_exec_stop", { run_id: 3 }))).toBe(
      "run_id=3 state=not_running run 3 is in state 'exited', not running",
    );
  });

  test("exec tools surface clear connection errors from the mocked client", async () => {
    const { server } = createHarness(registerExecTools, {
      resolveError: new Error("Cannot reach moor: connect ECONNREFUSED"),
    });

    await Promise.resolve(
      expect(server.call("moor_exec", { project: "app", command: "pwd" })).rejects.toThrow(
        "Cannot reach moor: connect ECONNREFUSED",
      ),
    );
  });
});

describe("env, cron, volume, and file tools", () => {
  test("moor_cron_run returns the run id to poll", async () => {
    const { api, server } = createHarness(registerEnvTools);
    api.on("POST", "/api/crons/3/run", () => json({ ok: true, run_id: 42 }));

    const result = await server.call("moor_cron_run", { cron_id: 3 });

    expect(structuredContent(result)).toEqual({ cron_id: 3, triggered: true, run_id: 42 });
    expect(toolText(result)).toContain("run 42");
  });

  test("moor_cron_run reports success when an older server omits the run id", async () => {
    const { api, server } = createHarness(registerEnvTools);
    api.on("POST", "/api/crons/3/run", () => json({ ok: true }));

    const result = await server.call("moor_cron_run", { cron_id: 3 });

    expect(structuredContent(result)).toEqual({ cron_id: 3, triggered: true });
    expect(toolText(result)).toContain("moor_runs");
  });

  test.each([
    ["a non-JSON body", () => new Response("<html></html>")],
    ["an invalid run id", () => json({ ok: true, run_id: 0 })],
    ["a missing ok flag", () => json({})],
  ])("moor_cron_run warns against a blind retry on %s", async (_name, respond) => {
    const { api, server } = createHarness(registerEnvTools);
    api.on("POST", "/api/crons/3/run", respond);

    await Promise.resolve(
      expect(server.call("moor_cron_run", { cron_id: 3 })).rejects.toThrow(
        "may have started a run",
      ),
    );
  });

  test("moor_env_list hides secret values unless explicitly requested", async () => {
    const { api, server } = createHarness(registerEnvTools);
    api.on("GET", "/api/projects/7/envs", () =>
      json([
        { key: "DATABASE_URL", value: "postgres://secret" },
        { key: "PUBLIC_MODE", value: "safe" },
      ]),
    );

    const result = await server.call("moor_env_list", { project: "app" });

    expect(toolText(result)).toBe("DATABASE_URL=(configured)\nPUBLIC_MODE=(configured)");
    expect(structuredContent(result)).toEqual({
      project: "app",
      rows: [
        { key: "DATABASE_URL", configured: true },
        { key: "PUBLIC_MODE", configured: true },
      ],
    });
    expect(
      toolText(await server.call("moor_env_list", { project: "app", include_values: true })),
    ).toBe("DATABASE_URL=postgres://secret\nPUBLIC_MODE=safe");
  });

  test("moor_env_set requires vars", async () => {
    const { server } = createHarness(registerEnvTools);

    await Promise.resolve(
      expect(server.call("moor_env_set", { project: "app" })).rejects.toThrow("expected record"),
    );
  });

  test("moor_env_set delegates merge and restart orchestration to one API request", async () => {
    const { api, server } = createHarness(registerEnvTools);
    api.on("POST", "/api/projects/7/envs", () => json({ updated_keys: ["B"], restarted: true }));

    const result = await server.call("moor_env_set", {
      project: "app",
      vars: { B: "2" },
    });

    expect(api.calls).toEqual([
      {
        method: "POST",
        path: "/api/projects/7/envs",
        body: { vars: { B: "2" } },
      },
    ]);
    expect(toolText(result)).toBe("Set B on app. Container restarted.");
    expect(structuredContent(result)).toEqual({
      project: "app",
      updated_keys: ["B"],
      restarted: true,
    });
  });

  test("moor_env_delete delegates a running-project restart to the API", async () => {
    const { api, server } = createHarness(registerEnvTools);
    api.on("POST", "/api/projects/7/envs/delete", () =>
      json({ deleted_keys: ["B"], missing_keys: ["MISSING"], restarted: true }),
    );

    const result = await server.call("moor_env_delete", {
      project: "app",
      keys: ["B", "MISSING"],
    });

    expect(api.calls).toEqual([
      { method: "POST", path: "/api/projects/7/envs/delete", body: { keys: ["B", "MISSING"] } },
    ]);
    expect(toolText(result)).toBe(
      "Deleted B from app. (Not present: MISSING.) Container restarted.",
    );
  });

  test("moor_env_delete preserves partial deletion details when restart fails", async () => {
    const { api, server } = createHarness(registerEnvTools);
    const failure = {
      error: "restart failed",
      env_updated: true,
      deleted_keys: ["A"],
      missing_keys: ["MISSING"],
      restarted: false,
    };
    api.on("POST", "/api/projects/7/envs/delete", () => json(failure, { status: 500 }));
    await Promise.resolve(
      expect(
        server.call("moor_env_delete", { project: "app", keys: ["A", "MISSING"] }),
      ).rejects.toThrow(JSON.stringify(failure)),
    );
  });

  test("moor_env_set surfaces JSON errors from the env write", async () => {
    const { api, server } = createHarness(registerEnvTools);
    api.on("POST", "/api/projects/7/envs", () => errorJson("env key is invalid", 400));

    await Promise.resolve(
      expect(
        server.call("moor_env_set", { project: "app", vars: { "BAD KEY": "x" } }),
      ).rejects.toThrow("Failed to set envs: env key is invalid"),
    );
  });

  test("cron create validates unsupported schedules before resolving the project", async () => {
    const { api, server } = createHarness(registerEnvTools);

    await Promise.resolve(
      expect(
        server.call("moor_cron_create", {
          project: "missing",
          name: "nightly",
          schedule: "0 0 * * 7",
          command: "echo hi",
        }),
      ).rejects.toThrow("Invalid schedule: day-of-week: 7 out of bounds [0-6]"),
    );
    expect(api.calls).toHaveLength(0);
  });

  test("cron list returns schedules for a project", async () => {
    const { api, server } = createHarness(registerEnvTools);
    api.on("GET", "/api/projects/7/crons", () =>
      json([{ id: 4, name: "nightly", schedule: "0 3 * * *", enabled: 1 }]),
    );

    const result = await server.call("moor_cron_list", { project: "app" });

    expect(api.calls).toEqual([{ method: "GET", path: "/api/projects/7/crons" }]);
    expect(structuredContent(result)).toEqual({
      project: "app",
      crons: [{ id: 4, name: "nightly", schedule: "0 3 * * *", enabled: 1 }],
    });
  });

  test("cron create forwards a multi-hour timeout", async () => {
    const { api, server } = createHarness(registerEnvTools);
    api.on("POST", "/api/projects/7/crons", () =>
      json({
        id: 4,
        enabled: 1,
        name: "pipeline",
        schedule: "30 7 * * *",
        command: "run-pipeline",
        timeout_ms: 21_600_000,
      }),
    );

    const result = await server.call("moor_cron_create", {
      project: "app",
      name: "pipeline",
      schedule: "30 7 * * *",
      command: "run-pipeline",
      timeout_ms: 21_600_000,
    });

    expect(api.calls[0]).toEqual({
      method: "POST",
      path: "/api/projects/7/crons",
      body: {
        name: "pipeline",
        schedule: "30 7 * * *",
        command: "run-pipeline",
        timeout_ms: 21_600_000,
      },
    });
    expect(structuredContent(result)).toMatchObject({
      id: 4,
      name: "pipeline",
      schedule: "30 7 * * *",
    });
  });

  test("cron update shapes enabled into the API's numeric flag", async () => {
    const { api, server } = createHarness(registerEnvTools);
    api.on("PUT", "/api/crons/3", () =>
      json({
        id: 3,
        enabled: 1,
        name: "nightly",
        schedule: "0 3 * * *",
        command: "echo hi",
      }),
    );

    const result = await server.call("moor_cron_update", {
      cron_id: 3,
      enabled: true,
    });

    expect(api.calls[0]).toEqual({
      method: "PUT",
      path: "/api/crons/3",
      body: { enabled: 1 },
    });
    expect(toolText(result)).toContain('"enabled": 1');
  });

  test("cron update forwards timeout_ms", async () => {
    const { api, server } = createHarness(registerEnvTools);
    api.on("PUT", "/api/crons/3", () =>
      json({
        id: 3,
        enabled: 1,
        name: "nightly",
        schedule: "0 3 * * *",
        command: "echo hi",
        timeout_ms: 10_800_000,
      }),
    );

    await server.call("moor_cron_update", {
      cron_id: 3,
      timeout_ms: 10_800_000,
    });

    expect(api.calls[0]).toEqual({
      method: "PUT",
      path: "/api/crons/3",
      body: { timeout_ms: 10_800_000 },
    });
  });

  test("file set requires exactly one content source via API error text", async () => {
    const { api, server } = createHarness(registerStorageTools);
    api.on("POST", "/api/projects/7/files", () =>
      errorJson("provide exactly one of content or env_ref", 400),
    );

    await Promise.resolve(
      expect(
        server.call("moor_file_set", {
          project: "app",
          path: "/etc/app.conf",
          content: "inline",
          env_ref: "APP_CONF",
        }),
      ).rejects.toThrow("Failed: provide exactly one of content or env_ref"),
    );
  });

  test("file set forwards the octal mode", async () => {
    const { api, server } = createHarness(registerStorageTools);
    api.on("POST", "/api/projects/7/files", () =>
      json(
        { id: 1, path: "/etc/key.pem", mode: "0600", source: "inline", env_ref: null },
        { status: 201 },
      ),
    );

    await server.call("moor_file_set", {
      project: "app",
      path: "/etc/key.pem",
      content: "secret",
      mode: "0600",
    });

    expect(api.calls[0]).toEqual({
      method: "POST",
      path: "/api/projects/7/files",
      body: { path: "/etc/key.pem", content: "secret", mode: "0600" },
    });
  });
});

describe("server tools", () => {
  test("moor_stats renders server and Docker disk stats", async () => {
    const { api, server } = createHarness(registerObservabilityTools);
    api.on("GET", "/api/server/stats", () =>
      json({
        hostname: "moorbox",
        os: "linux",
        uptime: "1 day",
        cpu: { percent: 25, cores: 4 },
        load: { one_min: 1.25, cores: 4, normalized_percent: 31 },
        memory: { total: "8 GB", used: "3 GB", percent: 38 },
        disk: { total: "100 GB", used: "50 GB", percent: 50 },
        disks: [{ mount: "/", total: "100 GB", used: "50 GB", percent: 50, label: "root" }],
        containers: { running: 2, total: 3 },
        docker: {
          images: { bytes: 1536, reclaimable_bytes: 512, count: 4, unused_count: 1 },
          containers: { bytes: 0, reclaimable_bytes: 0, count: 3, stopped_count: 1 },
          volumes: { bytes: 10 * 1024 * 1024, reclaimable_bytes: 0, count: 2, unused_count: 0 },
          build_cache: { bytes: 3 * 1024 ** 3, reclaimable_bytes: 1024, count: 8 },
        },
      }),
    );

    const result = await server.call("moor_stats");
    const text = toolText(result);

    expect(text).toContain("Host: moorbox");
    expect(text).toContain("Load (1m): 1.25 on 4 cores (31%)");
    expect(text).toContain("root (/): 50 GB / 100 GB (50%)");
    expect(text).toContain("Images: 1.5 KB (512 B reclaimable, 1/4 unused)");
    expect(text).toContain("Volumes: 10 MB (0 B reclaimable, 0/2 unused)");
    expect(text).toContain("Build cache: 3.0 GB (1.0 KB reclaimable, 8 entries)");
  });

  test("moor_project_history shows a crash's exit code and accepts servers that omit it", async () => {
    const { api, server } = createHarness(registerObservabilityTools);
    const event = { occurred_at_ms: 1, source: "docker_event" };
    api.on("GET", "/api/projects", () => json([projectFixture()]));
    api.on("GET", "/api/projects/7/stats/history?from=0&to=10", () =>
      json({
        from_ms: 0,
        to_ms: 10,
        events: [
          { ...event, action: "die", exit_code: 137 },
          { ...event, action: "start", exit_code: null },
          { ...event, action: "die" },
        ],
        summary: {
          sample_count: 0,
          running_sample_count: 0,
          cpu_percent_avg: null,
          cpu_percent_max: null,
          mem_bytes_max: null,
          net_rx_bytes_total: 0,
          net_tx_bytes_total: 0,
          event_counts: { die: 2, start: 1 },
          has_gap: true,
        },
      }),
    );

    const text = toolText(
      await server.call("moor_project_history", { project: "app", from_ms: 0, to_ms: 10 }),
    );

    expect(text).toContain("die (exit 137) (docker_event)");
    expect(text).toContain("start (docker_event)");
    expect(text).toContain("die (docker_event)");
    expect(text).toContain("events may be incomplete");
  });

  test("moor_drain_status renders drain state and active work", async () => {
    const { api, server } = createHarness(registerServerTools);
    api.on("GET", "/api/server/drain", () =>
      json({
        state: {
          enabled: true,
          reason: "updating moor",
          started_at: "2026-07-06T12:00:00Z",
          expires_at: "2026-07-06T12:30:00Z",
          clear_after_version: null,
        },
        active_work: {
          builds_in_flight: 1,
          execs_in_flight: 2,
          crons_in_flight: 0,
          terminals_open: 3,
        },
      }),
    );

    expect(toolText(await server.call("moor_drain_status"))).toMatchSnapshot();
  });

  test("moor_drain_enable surfaces JSON errors", async () => {
    const { api, server } = createHarness(registerServerTools);
    api.on("POST", "/api/server/drain/enable", () => errorJson("ttl_minutes is invalid", 400));

    await Promise.resolve(
      expect(server.call("moor_drain_enable", { reason: "test", ttl_minutes: -1 })).rejects.toThrow(
        "drain enable failed: 400 ttl_minutes is invalid",
      ),
    );
  });
});

describe("credential tools", () => {
  test("source credential check requires github_url", async () => {
    const { server } = createHarness(registerSourceCredentialTools);

    await Promise.resolve(
      expect(server.call("moor_source_credential_check", {})).rejects.toThrow("expected string"),
    );
  });

  test("source credential check returns structured API failures as tool errors", async () => {
    const { api, server } = createHarness(registerSourceCredentialTools);
    api.on("POST", "/api/server/source-credentials/check", () =>
      json(
        {
          code: "multiple_credentials",
          reason: "choose a credential",
          candidates: [1, 2],
        },
        { status: 409 },
      ),
    );

    const result = await server.call("moor_source_credential_check", {
      github_url: "https://github.com/owner/private",
    });

    expect(isErrorResult(result)).toBe(true);
    expect(toolText(result)).toBe(
      "check failed: code=multiple_credentials reason=choose a credential",
    );
    expect(structuredContent(result)).toEqual({
      code: "multiple_credentials",
      reason: "choose a credential",
      candidates: [1, 2],
    });
  });

  test("private source workflow checks, adds, rechecks, deploys, and polls", async () => {
    const { api, server } = createHarness((mcp, client) => {
      registerSourceCredentialTools(mcp, client);
      registerProjectTools(mcp, client);
      registerRunTools(mcp, client);
    });
    let checkCount = 0;
    api.on("POST", "/api/server/source-credentials/check", (body) => {
      checkCount += 1;
      if (checkCount === 1) {
        return json(
          { ok: false, code: "source_credential_required", hostname: "github.com" },
          { status: 401 },
        );
      }
      expect(body).toEqual({
        github_url: "https://github.com/acme/private-app",
        source_credential_id: 8,
      });
      return json({ ok: true, reachable: true, default_branch: "main" });
    });
    api.on("POST", "/api/server/source-credentials", () =>
      json(
        {
          id: 8,
          hostname: "github.com",
          label: "work",
          username: "x-access-token",
          secret: { configured: true, kind: "github_fine_grained_pat" },
          state: "active",
          expires_at: null,
          last_checked_at: null,
          last_check_status: null,
          created_at: "2026-12-21T18:00:00Z",
          updated_at: "2026-12-21T18:00:00Z",
        },
        { status: 201 },
      ),
    );
    api.on("POST", "/api/deploy", () =>
      json(
        {
          action: "created",
          project_id: 10,
          project_name: "private-app",
          env_keys: [],
          run: true,
          env_changes_pending_restart: false,
          run_id: 42,
          status: "running",
        },
        { status: 202 },
      ),
    );
    api.on("GET", "/api/runs/42", () =>
      json({
        id: 42,
        project_id: 10,
        cron_id: null,
        started_at: "2026-12-21T18:00:00Z",
        finished_at: "2026-12-21T18:00:03Z",
        exit_code: 0,
        stdout: "private image built\n",
        stderr: "",
        duration_ms: 3000,
      }),
    );

    const missing = await server.call("moor_source_credential_check", {
      github_url: "https://github.com/acme/private-app",
    });
    expect(isErrorResult(missing)).toBe(true);
    expect(structuredContent(missing)).toEqual({
      ok: false,
      code: "source_credential_required",
      hostname: "github.com",
    });

    const added = await server.call("moor_source_credential_add", {
      hostname: "github.com",
      label: "work",
      username: "x-access-token",
      secret: "github_pat_test-only",
    });
    expect(toolText(added)).toContain("Added source credential");

    const checked = await server.call("moor_source_credential_check", {
      github_url: "https://github.com/acme/private-app",
      source_credential_id: 8,
    });
    expect(structuredContent(checked)).toMatchObject({ ok: true, reachable: true });

    const accepted = await server.call("moor_deploy", {
      name: "private-app",
      github_url: "https://github.com/acme/private-app",
      source_credential_id: 8,
      wait: false,
    });
    const inspected = await server.call("moor_run_get", { run_id: 42 });
    expect(toolText(accepted)).toContain("Deployment accepted as run 42");
    expect(toolText(inspected)).toContain("deploy success");
    expect(toolText(inspected)).toContain("private image built");
  });

  test("registry credential update validates that at least one field changes", async () => {
    const { api, server } = createHarness(registerRegistryAndDnsTools);

    await Promise.resolve(
      expect(server.call("moor_registry_credential_update", { id: 1 })).rejects.toThrow(
        "must provide at least one of username or secret to update",
      ),
    );
    expect(api.calls).toHaveLength(0);
  });
});

describe("cleanup tools", () => {
  test("cleanup plan renders candidates and candidates_json", async () => {
    const { api, server } = createHarness(registerCleanupTools);
    api.on("POST", "/api/server/cleanup/plan", () =>
      json({
        total_reclaimable_bytes: 2560,
        candidates: [
          { category: "build_cache", reclaimable_bytes: 1536, label: "caution" },
          {
            category: "dangling_image",
            id: "sha256:abc",
            reclaimable_bytes: 1024,
            repo_tags: [],
            label: "safe",
          },
        ],
      }),
    );

    const result = await server.call("moor_cleanup_plan", { scope: ["build_cache"] });
    const text = toolText(result);

    expect(api.calls[0]).toEqual({
      method: "POST",
      path: "/api/server/cleanup/plan",
      body: { scope: ["build_cache"] },
    });
    expect(text).toContain("2 candidate(s), total reclaimable: 2.5 KB.");
    expect(text).toContain("build_cache [caution] \u2014 1.5 KB reclaimable");
    expect(text).toContain("dangling_image [safe] id=sha256:abc 1.0 KB");
    expect(text).toContain("candidates_json:");
  });

  test("cleanup plan rejects a total that does not match the candidate bytes", async () => {
    const { api, server } = createHarness(registerCleanupTools);
    api.on("POST", "/api/server/cleanup/plan", () =>
      json({
        total_reclaimable_bytes: 10 * 1024 * 1024,
        candidates: [{ category: "build_cache", reclaimable_bytes: 1536, label: "caution" }],
      }),
    );

    await Promise.resolve(
      expect(server.call("moor_cleanup_plan", {})).rejects.toThrow(
        "invalid response from /api/server/cleanup/plan: total_reclaimable_bytes: does not equal the sum of candidate reclaimable_bytes",
      ),
    );
  });

  test("cleanup plan rejects malformed candidates", async () => {
    const { api, server } = createHarness(registerCleanupTools);
    api.on("POST", "/api/server/cleanup/plan", () =>
      json({
        total_reclaimable_bytes: 1024,
        candidates: [
          { category: "dangling_image", id: " ", reclaimable_bytes: 1024, label: "safe" },
        ],
      }),
    );

    await Promise.resolve(
      expect(server.call("moor_cleanup_plan", {})).rejects.toThrow(
        "invalid response from /api/server/cleanup/plan: candidates.0.id: must not be empty; candidates.0.repo_tags:",
      ),
    );
  });

  test("cleanup execute renders per-candidate results", async () => {
    const { api, server } = createHarness(registerCleanupTools);
    api.on("POST", "/api/server/cleanup/execute", () =>
      json({
        audit_id: 4,
        total_reclaimed_bytes: 2048,
        results: [
          { category: "build_cache", reclaimed_bytes: 2048, error: null },
          { category: "dangling_image", id: "sha256:abc", reclaimed_bytes: 0, error: "in use" },
        ],
      }),
    );

    const result = await server.call("moor_cleanup_execute", {
      candidates: [{ category: "build_cache" }, { category: "dangling_image", id: "sha256:abc" }],
    });

    expect(toolText(result).split("\n")).toEqual([
      "audit_id=4 total_reclaimed=2.0 KB",
      "",
      "build_cache: reclaimed=2.0 KB ok",
      "dangling_image id=sha256:abc reclaimed=0 B ERROR: in use",
    ]);
  });

  test("cleanup execute warns about partial deletion on a malformed success body", async () => {
    const { api, server } = createHarness(registerCleanupTools);
    api.on("POST", "/api/server/cleanup/execute", () =>
      json({
        audit_id: 4,
        total_reclaimed_bytes: 2048,
        results: [{ category: "dangling_image", id: "sha256:other", reclaimed_bytes: 2048 }],
      }),
    );

    const call = server.call("moor_cleanup_execute", {
      candidates: [{ category: "dangling_image", id: "sha256:abc" }],
    });

    await Promise.resolve(
      expect(call).rejects.toThrow(
        "invalid response from /api/server/cleanup/execute: results.0.error:",
      ),
    );
    await Promise.resolve(
      expect(call).rejects.toThrow("Outcome unknown: deletion may have partially happened."),
    );
  });

  test("cleanup execute rejects results that do not match the submitted candidates", async () => {
    const { api, server } = createHarness(registerCleanupTools);
    api.on("POST", "/api/server/cleanup/execute", () =>
      json({
        audit_id: 4,
        total_reclaimed_bytes: 0,
        results: [
          { category: "dangling_image", id: "sha256:other", reclaimed_bytes: 0, error: null },
        ],
      }),
    );

    await Promise.resolve(
      expect(
        server.call("moor_cleanup_execute", {
          candidates: [{ category: "dangling_image", id: "sha256:abc" }],
        }),
      ).rejects.toThrow(
        "invalid response from /api/server/cleanup/execute: results.0: id does not match the submitted candidate. Outcome unknown",
      ),
    );
  });

  test("cleanup execute requires at least one candidate", async () => {
    const { server } = createHarness(registerCleanupTools);

    await Promise.resolve(
      expect(server.call("moor_cleanup_execute", { candidates: [] })).rejects.toThrow("Too small"),
    );
  });

  test("cleanup execute surfaces JSON API errors", async () => {
    const { api, server } = createHarness(registerCleanupTools);
    api.on("POST", "/api/server/cleanup/execute", () => errorJson("docker prune failed", 500));

    await Promise.resolve(
      expect(
        server.call("moor_cleanup_execute", { candidates: [{ category: "build_cache" }] }),
      ).rejects.toThrow("execute failed: 500 docker prune failed"),
    );
  });
});

describe("update tools", () => {
  test("moor_update_status renders preflight state", async () => {
    const { api, server } = createHarness(registerUpdateTools);
    api.on("GET", "/api/server/update-status", () =>
      json({
        current: {
          version: "0.53.0",
          image_id: "sha256:local",
          repo_digest: null,
          started_at: "2026-07-06T12:00:00Z",
        },
        available: {
          latest_tag: "latest",
          latest_digest: null,
          update_available: null,
          registry_error: "timeout",
        },
        active_work: {
          builds_in_flight: 1,
          execs_in_flight: 0,
          crons_in_flight: 0,
          terminals_open: 0,
        },
        db_backup: {
          last_backup_at: null,
          age_seconds: null,
          location: null,
        },
        safe_to_update: false,
        unsafe_reasons: ["builds in flight"],
        recommended_command: "docker compose pull moor && docker compose up -d moor",
      }),
    );

    expect(toolText(await server.call("moor_update_status"))).toMatchSnapshot();
  });

  test("moor_update_apply surfaces structured refusal details", async () => {
    const { api, server } = createHarness(registerUpdateTools);
    api.on("POST", "/api/server/update/apply", () =>
      json(
        {
          error: {
            code: "unsafe",
            reason: "active work is running",
            unsafe_reasons: ["1 build in flight", "1 exec in flight"],
          },
        },
        { status: 409 },
      ),
    );

    await Promise.resolve(
      expect(server.call("moor_update_apply", { bypass: ["unknown_digest"] })).rejects.toThrow(
        "moor_update_apply refused [unsafe]: active work is running\nunsafe_reasons:\n  - 1 build in flight\n  - 1 exec in flight",
      ),
    );
  });

  test("moor_update_apply reports the HTTP status when the refusal body is not JSON", async () => {
    const { api, server } = createHarness(registerUpdateTools);
    api.on(
      "POST",
      "/api/server/update/apply",
      () => new Response("<html>Bad Gateway</html>", { status: 502 }),
    );

    await Promise.resolve(
      expect(server.call("moor_update_apply", {})).rejects.toThrow(
        "moor_update_apply refused [HTTP 502]: no detail",
      ),
    );
  });

  test("moor_update_audit passes limit and renders empty audit list", async () => {
    const { api, server } = createHarness(registerUpdateTools);
    api.on("GET", "/api/server/update/audit?limit=5", () => json({ rows: [] }));

    const result = await server.call("moor_update_audit", { limit: 5, tail_bytes: 0 });

    expect(api.calls[0]).toEqual({
      method: "GET",
      path: "/api/server/update/audit?limit=5",
    });
    expect(toolText(result)).toContain("no update attempts recorded yet");
  });
});
