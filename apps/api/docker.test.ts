process.env.MOOR_DB_PATH = ":memory:";
process.env.HOSTNAME = "";

import { BinaryWriter, WireType } from "@bufbuild/protobuf/wire";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { ResolvedFile } from "./container-config";
import type { DockerFetch } from "./docker";

const {
  buildContainerCreateBody,
  buildImageStreaming,
  createAndStartContainer,
  execInContainer,
  execInContainerStreaming,
  pullImageStreaming,
  stopContainer,
} = await import("./docker");
const { classifyBuildError } = await import("./build-error-classifier");
const { default: db } = await import("./db");
const { createCredential } = await import("./registry-credentials-db");

async function rejectionOf(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof Error) return error;
    throw new Error(`expected an Error rejection, got ${String(error)}`, { cause: error });
  }
  throw new Error("expected promise to reject");
}

type DockerCall = {
  path: string;
  method: string;
  headers?: HeadersInit;
  body?: BodyInit | null;
  timeout?: number;
};

function streamResponse(chunks: string[], status = 200): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, { status });
}

function recordCall(calls: DockerCall[], path: string, opts?: RequestInit & { timeout?: number }) {
  calls.push({
    path,
    method: opts?.method ?? "GET",
    headers: opts?.headers,
    body: opts?.body,
    timeout: opts?.timeout,
  });
}

function parseJsonBody(body: BodyInit | null | undefined): Record<string, unknown> {
  if (typeof body !== "string") {
    throw new Error("expected JSON string body");
  }
  const parsed: unknown = JSON.parse(body);
  if (!isRecord(parsed)) throw new Error("expected JSON object");
  return parsed;
}

function headerValue(headers: HeadersInit | undefined, name: string): string | null {
  if (!headers) return null;
  if (headers instanceof Headers) return headers.get(name);
  const lower = name.toLowerCase();
  if (Array.isArray(headers)) {
    return headers.find(([key]) => key.toLowerCase() === lower)?.[1] ?? null;
  }
  const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === lower);
  return entry?.[1] ?? null;
}

function tarField(buf: Uint8Array, offset: number, len: number): string {
  let end = offset;
  while (end < offset + len && buf[end] !== 0) end++;
  return new TextDecoder().decode(buf.slice(offset, end));
}

function tarContent(buf: Uint8Array, len: number): string {
  return new TextDecoder().decode(buf.slice(512, 512 + len));
}

function dockerFetchForCreate(calls: DockerCall[], id: string): DockerFetch {
  return async (path, opts) => {
    recordCall(calls, path, opts);
    if (path.includes("/containers/create")) {
      return Response.json({ Id: id }, { status: 201 });
    }
    return new Response("", { status: path.endsWith("/start") ? 204 : 200 });
  };
}

beforeEach(() => {
  process.env.HOSTNAME = "";
  db.query("DELETE FROM registry_credentials").run();
});

const openFakeSession = async () => ({ id: "test-session", close: () => {} });

describe("buildImageStreaming", () => {
  test("parses chunked JSON frames, omits progress frames, and sends build params", async () => {
    const calls: DockerCall[] = [];
    const imageId = "sha256:abcdef1234567890abcdef";
    const fetchImpl: DockerFetch = async (path, opts) => {
      recordCall(calls, path, opts);
      return streamResponse([
        '{"stream":"Step 1/2\\n"}\n{"status":"Downloading","id":"layer1","progress":"[=>]"}\n',
        `{"status":"Download complete","id":"layer1"}\n{"aux":{"ID":"${imageId}"}}\npla`,
        "in text\n",
      ]);
    };
    const lines: string[] = [];

    await buildImageStreaming(
      "https://github.com/acme/app",
      "main",
      "Dockerfile.prod",
      "moor/app:latest",
      (line) => lines.push(line),
      true,
      undefined,
      fetchImpl,
      openFakeSession,
    );

    expect(lines).toEqual([
      "Step 1/2\n",
      "layer1: Download complete\n",
      `Built image: ${imageId.slice(0, 19)}\n`,
      "plain text\n",
    ]);
    expect(calls).toHaveLength(1);
    const [buildCall] = calls;
    if (!buildCall) throw new Error("expected a build call");
    const url = new URL(`http://localhost${buildCall.path}`);
    expect(url.pathname).toBe("/v1.44/build");
    expect(url.searchParams.get("version")).toBe("2");
    expect(url.searchParams.get("session")).toBe("test-session");
    expect(url.searchParams.get("buildargs")).toBe('{"BUILDKIT_CONTEXT_KEEP_GIT_DIR":"1"}');
    expect(url.searchParams.get("remote")).toBe("https://github.com/acme/app.git#main");
    expect(url.searchParams.get("dockerfile")).toBe("Dockerfile.prod");
    expect(url.searchParams.get("t")).toBe("moor/app:latest");
    expect(url.searchParams.get("nocache")).toBe("true");
    expect(buildCall.method).toBe("POST");
    expect(buildCall.timeout).toBe(1_800_000);
  });

  test("streams BuildKit steps and output without printing the private clone URL", async () => {
    const clone = "https://user:secret@github.com/acme/private";
    const signal = new AbortController().signal;
    const lines: string[] = [];
    const waiting = new BinaryWriter()
      .tag(3, WireType.LengthDelimited)
      .string("waiting step")
      .finish();
    const vertex = new BinaryWriter()
      .tag(3, WireType.LengthDelimited)
      .string("load " + clone)
      .tag(5, WireType.LengthDelimited)
      .bytes(new Uint8Array())
      .finish();
    const log = new BinaryWriter()
      .tag(3, WireType.Varint)
      .uint32(1)
      .tag(4, WireType.LengthDelimited)
      .string("hello\n")
      .finish();
    const trace = new BinaryWriter()
      .tag(1, WireType.LengthDelimited)
      .bytes(waiting)
      .tag(1, WireType.LengthDelimited)
      .bytes(vertex)
      .tag(3, WireType.LengthDelimited)
      .bytes(log)
      .finish();
    const frame = JSON.stringify({
      id: "moby.buildkit.trace",
      aux: Buffer.from(trace).toString("base64"),
    });
    await buildImageStreaming(
      clone,
      "dev",
      "Dockerfile",
      "app",
      (line) => lines.push(line),
      false,
      signal,
      async (path, options) => {
        expect(new URL(path, "http://docker").searchParams.get("remote")).toBe(clone + ".git#dev");
        expect(options?.signal).toBe(signal);
        return streamResponse([frame.slice(0, 40), frame.slice(40)]);
      },
      openFakeSession,
    );
    expect(lines.join("")).toBe("load https://github.com/acme/private\nhello\n");
  });

  test("propagates cancellation to the build request", async () => {
    const abort = new AbortController();
    const closed: string[] = [];
    const error = await rejectionOf(
      buildImageStreaming(
        "https://github.com/acme/app",
        "main",
        "Dockerfile",
        "app",
        () => {},
        false,
        abort.signal,
        async (_path, options) => {
          abort.abort();
          options?.signal?.throwIfAborted();
          return streamResponse([]);
        },
        async () => ({ id: "cancelled", close: () => closed.push("cancelled") }),
      ),
    );
    expect(error.name).toBe("AbortError");
    expect(closed).toEqual(["cancelled"]);
  });

  test("redacts Docker error frames while preserving build-error classification", async () => {
    const fetchImpl: DockerFetch = async () =>
      streamResponse([
        `${JSON.stringify({
          error: [
            "fatal: could not read Username for",
            "'https://user:secret@github.com/acme/private': terminal prompts disabled",
          ].join(" "),
        })}\n`,
      ]);
    const lines: string[] = [];
    let thrown: unknown;

    try {
      await buildImageStreaming(
        "https://user:secret@github.com/acme/private",
        "main",
        "Dockerfile",
        "moor/private:latest",
        (line) => lines.push(line),
        false,
        undefined,
        fetchImpl,
        openFakeSession,
      );
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    const message = thrown instanceof Error ? thrown.message : "";
    expect(message).toContain("terminal prompts disabled");
    expect(message).not.toContain("secret");
    expect(lines.join("")).not.toContain("secret");
    expect(classifyBuildError(message)).toBe("source_credential_required");
  });
});

describe("pullImageStreaming", () => {
  test("parses progress output and sends X-Registry-Auth from stored credentials", async () => {
    createCredential({ hostname: "ghcr.io", username: "alice", secret: "ghp_secret" });
    const calls: DockerCall[] = [];
    const fetchImpl: DockerFetch = async (path, opts) => {
      recordCall(calls, path, opts);
      if (path === "/v1.44/version") {
        return Response.json({ Os: "linux", Arch: "amd64" });
      }
      return streamResponse([
        '{"status":"Pulling from acme/app"}\n',
        '{"status":"Downloading","id":"layer1","progress":"[==>]"}\n',
        '{"status":"Download complete","id":"layer1"}\n',
      ]);
    };
    const lines: string[] = [];

    await pullImageStreaming(
      "ghcr.io/acme/app:1.2.3",
      (line) => lines.push(line),
      undefined,
      fetchImpl,
    );

    expect(lines).toEqual(["Pulling from acme/app\n", "layer1: Download complete\n"]);
    const createCall = calls.find((call) => call.path.startsWith("/v1.44/images/create?"));
    expect(createCall).toBeDefined();
    if (!createCall) throw new Error("missing image create call");
    const url = new URL(`http://localhost${createCall.path}`);
    expect(url.searchParams.get("fromImage")).toBe("ghcr.io/acme/app");
    expect(url.searchParams.get("tag")).toBe("1.2.3");
    expect(url.searchParams.get("platform")).toBe("linux/amd64");

    const authHeader = headerValue(createCall.headers, "X-Registry-Auth");
    expect(authHeader).toBeTruthy();
    if (!authHeader) throw new Error("missing X-Registry-Auth header");
    const decoded = parseJsonBody(Buffer.from(authHeader, "base64url").toString("utf8"));
    expect(decoded).toEqual({
      username: "alice",
      password: "ghp_secret",
      serveraddress: "ghcr.io",
    });
  });

  test("throws Docker pull error frames after emitting the parsed error line", async () => {
    const fetchImpl: DockerFetch = async (path) => {
      if (path === "/v1.44/version") return new Response("", { status: 404 });
      return streamResponse(['{"error":"manifest unknown"}\n']);
    };
    const lines: string[] = [];

    const error = await rejectionOf(
      pullImageStreaming(
        "ghcr.io/acme/missing:latest",
        (line) => lines.push(line),
        undefined,
        fetchImpl,
      ),
    );
    expect(error.message).toContain("ERROR: manifest unknown");
    expect(lines).toEqual(["ERROR: manifest unknown\n"]);
  });
});

describe("container create body and file injection", () => {
  test("builds env, ports, volumes, restart policy, labels, command, and entrypoint", () => {
    const body = buildContainerCreateBody({
      imageTag: "ghcr.io/acme/app:1.2.3",
      envVars: [
        { key: "NODE_ENV", value: "production" },
        { key: "TOKEN", value: "secret" },
      ],
      ports: [
        { host_port: 18080, container_port: 8080 },
        { host_port: 19090, container_port: 9090 },
      ],
      restartPolicy: "on-failure",
      limits: { memoryLimitMb: 256, cpus: 1.5 },
      volumes: [{ docker_name: "moor_data", target: "/data" }],
      labels: { "sh.moor.project_id": "42", "com.example.role": "api" },
      command: ["bun", "start"],
      entrypoint: ["/usr/bin/env"],
    });

    expect(body.Image).toBe("ghcr.io/acme/app:1.2.3");
    expect(body.Env).toEqual(["NODE_ENV=production", "TOKEN=secret"]);
    expect(body.ExposedPorts).toEqual({ "8080/tcp": {}, "9090/tcp": {} });
    expect(body.Labels).toEqual({ "sh.moor.project_id": "42", "com.example.role": "api" });
    expect(body.Cmd).toEqual(["bun", "start"]);
    expect(body.Entrypoint).toEqual(["/usr/bin/env"]);

    if (!isRecord(body.HostConfig)) throw new Error("expected host config object");
    const hostConfig = body.HostConfig;
    expect(hostConfig.RestartPolicy).toEqual({ Name: "on-failure" });
    expect(hostConfig.PortBindings).toEqual({
      "8080/tcp": [{ HostIp: "127.0.0.1", HostPort: "18080" }],
      "9090/tcp": [{ HostIp: "127.0.0.1", HostPort: "19090" }],
    });
    expect(hostConfig.Mounts).toEqual([{ Type: "volume", Source: "moor_data", Target: "/data" }]);
    expect(hostConfig.Memory).toBe(268_435_456);
    expect(hostConfig.MemorySwap).toBe(268_435_456);
    expect(hostConfig.NanoCpus).toBe(1_500_000_000);
  });

  test("sends the create request body and injects declared files before start", async () => {
    const calls: DockerCall[] = [];
    const files: ResolvedFile[] = [
      { path: "/etc/moor/config.json", content: '{"ok":true}', mode: 0o600 },
    ];

    const id = await createAndStartContainer(
      "ghcr.io/acme/app:1.2.3",
      "moor-api",
      [{ key: "NODE_ENV", value: "production" }],
      [{ host_port: 18080, container_port: 8080 }],
      "unless-stopped",
      {},
      [{ docker_name: "moor_api_data", target: "/var/lib/app" }],
      { "sh.moor.project_name": "api" },
      { command: ["serve"], entrypoint: ["/entrypoint.sh"], files },
      dockerFetchForCreate(calls, "container-created"),
    );

    expect(id).toBe("container-created");
    const createIdx = calls.findIndex((call) => call.path.includes("/containers/create"));
    const archiveIdx = calls.findIndex((call) => call.path.includes("/archive"));
    const startIdx = calls.findIndex((call) => call.path.endsWith("/start"));
    expect(createIdx).toBeGreaterThanOrEqual(0);
    expect(archiveIdx).toBeGreaterThan(createIdx);
    expect(startIdx).toBeGreaterThan(archiveIdx);

    const createCall = calls[createIdx];
    if (!createCall) throw new Error("expected a create call");
    const createBody = parseJsonBody(createCall.body);
    expect(createBody.Image).toBe("ghcr.io/acme/app:1.2.3");
    expect(createBody.Env).toEqual(["NODE_ENV=production"]);
    expect(createBody.Cmd).toEqual(["serve"]);
    expect(createBody.Entrypoint).toEqual(["/entrypoint.sh"]);
    expect(createBody.Labels).toEqual({ "sh.moor.project_name": "api" });

    const archiveCall = calls[archiveIdx];
    if (!archiveCall) throw new Error("expected an archive call");
    expect(headerValue(archiveCall.headers, "Content-Type")).toBe("application/x-tar");
    expect(archiveCall.body).toBeInstanceOf(Uint8Array);
    if (!(archiveCall.body instanceof Uint8Array)) throw new Error("expected tar archive body");
    const tar = archiveCall.body;
    expect(tarField(tar, 0, 100)).toBe("etc/moor/config.json");
    expect(Number.parseInt(tarField(tar, 100, 8), 8)).toBe(0o600);
    expect(tarContent(tar, '{"ok":true}'.length)).toBe('{"ok":true}');
  });
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

describe("compose network attach", () => {
  test("creates the container on the compose network without a separate connect call", async () => {
    process.env.HOSTNAME = "moor-self";
    const calls: DockerCall[] = [];
    const fetchImpl: DockerFetch = async (path, opts) => {
      recordCall(calls, path, opts);
      if (path.includes("/containers/create")) {
        return Response.json({ Id: "container-net" }, { status: 201 });
      }
      if (path === "/v1.44/containers/moor-self/json") {
        return Response.json({
          Config: { Labels: { "com.docker.compose.project": "moorproj" } },
        });
      }
      if (path.startsWith("/v1.44/networks?")) {
        return Response.json([{ Name: "moorproj_default" }]);
      }
      return new Response("", { status: path.endsWith("/start") ? 204 : 200 });
    };

    const id = await createAndStartContainer(
      "alpine:latest",
      "moor-api",
      [],
      [],
      "unless-stopped",
      {},
      [],
      {},
      {},
      fetchImpl,
    );

    expect(id).toBe("container-net");
    const networksCall = calls.find((call) => call.path.startsWith("/v1.44/networks?"));
    expect(networksCall).toBeDefined();
    if (!networksCall) throw new Error("missing network list call");
    const filters = new URL(`http://localhost${networksCall.path}`).searchParams.get("filters");
    expect(filters ? JSON.parse(filters) : null).toEqual({
      label: ["com.docker.compose.project=moorproj", "com.docker.compose.network=default"],
    });

    const createCall = calls.find((call) => call.path.includes("/containers/create"));
    expect(parseJsonBody(createCall?.body)).toMatchObject({
      HostConfig: { NetworkMode: "moorproj_default" },
    });
    expect(calls.some((call) => call.path.endsWith("/connect"))).toBe(false);
  });

  test("a failed network lookup leaves the existing container alone", async () => {
    process.env.HOSTNAME = "moor-self";
    const calls: DockerCall[] = [];
    const fetchImpl: DockerFetch = async (path, opts) => {
      recordCall(calls, path, opts);
      if (path.includes("/containers/create")) {
        return Response.json({ Id: "container-net-fail" }, { status: 201 });
      }
      if (path === "/v1.44/containers/moor-self/json") {
        return Response.json({
          Config: { Labels: { "com.docker.compose.project": "moorproj" } },
        });
      }
      if (path.startsWith("/v1.44/networks?")) {
        return new Response("unavailable", { status: 500 });
      }
      return new Response("", { status: 204 });
    };

    const error = await rejectionOf(
      createAndStartContainer(
        "alpine:latest",
        "moor-api",
        [],
        [],
        "unless-stopped",
        {},
        [],
        {},
        {},
        fetchImpl,
      ),
    );
    expect(error.message).toContain("Network list failed: 500");
    expect(calls.map((call) => call.method)).not.toContain("DELETE");
    expect(calls.some((call) => call.path.includes("/containers/create"))).toBe(false);
  });

  test("outside compose, creates the container on Docker's default network", async () => {
    process.env.HOSTNAME = "moor-self";
    const calls: DockerCall[] = [];
    const fetchImpl: DockerFetch = async (path, opts) => {
      recordCall(calls, path, opts);
      if (path.includes("/containers/create")) {
        return Response.json({ Id: "container-plain" }, { status: 201 });
      }
      if (path === "/v1.44/containers/moor-self/json") {
        return new Response("no such container", { status: 404 });
      }
      return new Response("", { status: 204 });
    };

    const id = await createAndStartContainer(
      "alpine:latest",
      "moor-api",
      [],
      [],
      "unless-stopped",
      {},
      [],
      {},
      {},
      fetchImpl,
    );

    expect(id).toBe("container-plain");
    const createCall = calls.find((call) => call.path.includes("/containers/create"));
    const hostConfig = parseJsonBody(createCall?.body).HostConfig;
    if (!isRecord(hostConfig)) throw new Error("expected host config object");
    expect(hostConfig).not.toHaveProperty("NetworkMode");
    expect(calls.some((call) => call.path.startsWith("/v1.44/networks"))).toBe(false);
    expect(calls.some((call) => call.path === "/v1.44/containers/container-plain/start")).toBe(
      true,
    );
  });
});

describe("start cleanup and status handling", () => {
  test("start status 304 is accepted and does not remove the created container", async () => {
    const calls: DockerCall[] = [];
    const fetchImpl: DockerFetch = async (path, opts) => {
      recordCall(calls, path, opts);
      if (path.includes("/containers/create")) {
        return Response.json({ Id: "container-304" }, { status: 201 });
      }
      if (path.endsWith("/start")) return new Response("", { status: 304 });
      return new Response("", { status: 404 });
    };

    const id = await createAndStartContainer(
      "alpine:latest",
      "moor-api",
      [],
      [],
      "unless-stopped",
      {},
      [],
      {},
      {},
      fetchImpl,
    );

    expect(id).toBe("container-304");
    expect(calls.some((call) => call.path === "/v1.44/containers/container-304?force=true")).toBe(
      false,
    );
  });

  test("failed start removes the created container and rethrows the start error", async () => {
    const calls: DockerCall[] = [];
    const fetchImpl: DockerFetch = async (path, opts) => {
      recordCall(calls, path, opts);
      if (path.includes("/containers/create")) {
        return Response.json({ Id: "container-failed" }, { status: 201 });
      }
      if (path.endsWith("/start")) return new Response("boom", { status: 500 });
      return new Response("", { status: 204 });
    };

    const error = await rejectionOf(
      createAndStartContainer(
        "alpine:latest",
        "moor-api",
        [],
        [],
        "unless-stopped",
        {},
        [],
        {},
        {},
        fetchImpl,
      ),
    );
    expect(error.message).toContain("Container start failed: boom");

    const startIdx = calls.findIndex((call) => call.path.endsWith("/start"));
    const cleanupIdx = calls.findIndex(
      (call) => call.path === "/v1.44/containers/container-failed?force=true",
    );
    expect(startIdx).toBeGreaterThanOrEqual(0);
    expect(cleanupIdx).toBeGreaterThan(startIdx);
  });
});

describe("exec exit-code inspection", () => {
  let restoreFetch: () => void = () => {};
  afterEach(() => restoreFetch());

  function fakeExecDaemon(
    inspect: () => Response,
    output = () => new Response(new Uint8Array(0)),
  ): {
    inspectCalls: () => number;
    execBodies: string[];
  } {
    let inspectCount = 0;
    const execBodies: string[] = [];
    const handler = async (
      input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      const { pathname } = new URL(input instanceof Request ? input.url : input);
      if (pathname === "/v1.44/containers/container-1/exec") {
        execBodies.push(typeof init?.body === "string" ? init.body : "");
        return Response.json({ Id: "exec-1" }, { status: 201 });
      }
      if (pathname === "/v1.44/exec/exec-1/start")
        return execBodies.length === 1 ? output() : new Response(new Uint8Array(0));
      if (pathname === "/v1.44/exec/exec-1/json") {
        inspectCount++;
        return inspect();
      }
      return new Response("unexpected path", { status: 404 });
    };
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(handler, { preconnect: () => {} }),
    );
    restoreFetch = () => fetchSpy.mockRestore();
    return { inspectCalls: () => inspectCount, execBodies };
  }

  async function settled(daemon: { inspectCalls: () => number }, count: number): Promise<void> {
    for (let i = 0; i < 100 && daemon.inspectCalls() < count; i++) await Bun.sleep(1);
    expect(daemon.inspectCalls()).toBe(count);
  }

  const streamCallbacks = { onStdout: () => {}, onStderr: () => {} };

  test("streaming exec rejects when exec inspect returns 500", async () => {
    fakeExecDaemon(() => new Response("daemon exploded", { status: 500 }));
    const error = await rejectionOf(
      execInContainerStreaming("container-1", "true", streamCallbacks),
    );
    expect(error.message).toBe("Exec inspect failed: 500 daemon exploded");
  });

  test("streaming exec still removes its pid file when exec inspect fails", async () => {
    const daemon = fakeExecDaemon(() => new Response("daemon exploded", { status: 500 }));
    const error = await rejectionOf(
      execInContainerStreaming("container-1", "true", streamCallbacks),
    );
    expect(error.message).toBe("Exec inspect failed: 500 daemon exploded");
    for (let i = 0; i < 100 && daemon.execBodies.length < 2; i++) await Bun.sleep(1);
    expect(daemon.execBodies).toHaveLength(2);
    expect(daemon.execBodies[1]).toContain("rm -f /tmp/.moor-exec-");
  });

  test("streaming exec rejects when exec inspect returns a non-JSON body", async () => {
    fakeExecDaemon(() => new Response("not json", { status: 200 }));
    const error = await rejectionOf(
      execInContainerStreaming("container-1", "true", streamCallbacks),
    );
    expect(error.message).toBe("Exec inspect returned an invalid payload");
  });

  test("streaming exec rejects when exec inspect omits ExitCode", async () => {
    fakeExecDaemon(() => Response.json({}));
    const error = await rejectionOf(
      execInContainerStreaming("container-1", "true", streamCallbacks),
    );
    expect(error.message).toBe("Exec inspect returned an invalid payload");
  });

  test("streaming exec reports a null ExitCode as null", async () => {
    const daemon = fakeExecDaemon(() => Response.json({ ExitCode: null }));
    expect(await execInContainerStreaming("container-1", "true", streamCallbacks)).toEqual({
      exitCode: null,
    });
    await settled(daemon, 2);
  });

  test("streaming exec reports a numeric ExitCode", async () => {
    const daemon = fakeExecDaemon(() => Response.json({ ExitCode: 3 }));
    expect(await execInContainerStreaming("container-1", "true", streamCallbacks)).toEqual({
      exitCode: 3,
    });
    await settled(daemon, 2);
  });

  test("timed exec can stream frames without buffering the response", async () => {
    const received: number[] = [];
    const daemon = fakeExecDaemon(
      () => Response.json({ ExitCode: 0 }),
      () => {
        const response = new Response(Uint8Array.of(1, 0, 0, 0, 0, 0, 0, 2, 65, 66));
        response.arrayBuffer = async () => {
          throw new Error("unexpected buffering");
        };
        return response;
      },
    );
    const result = await execInContainer("container-1", "true", {
      output: { onStdout: (bytes) => received.push(...bytes), onStderr: () => {} },
    });
    expect(received).toEqual([65, 66]);
    expect(result).toEqual({ exitCode: 0, stdout: "", stderr: "" });
    await settled(daemon, 2);
  });

  test("buffered exec requires a numeric ExitCode", async () => {
    const daemon = fakeExecDaemon(() => Response.json({ ExitCode: null }));
    const error = await rejectionOf(execInContainer("container-1", "true"));
    expect(error.message).toBe("Exec exec-1 finished without an exit code");
    await settled(daemon, 2);
  });

  test("buffered exec returns a numeric ExitCode", async () => {
    const daemon = fakeExecDaemon(() => Response.json({ ExitCode: 3 }));
    expect(await execInContainer("container-1", "true")).toEqual({
      exitCode: 3,
      stdout: "",
      stderr: "",
    });
    await settled(daemon, 2);
  });
});

test.each([
  [204, true],
  [304, false],
  [404, false],
])("a stop that Docker answers with %d reports wasRunning=%p", async (status, wasRunning) => {
  const docker = spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status }));
  const result = await stopContainer("C");
  docker.mockRestore();
  expect(result).toEqual({ wasRunning });
});
