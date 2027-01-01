process.env.MOOR_DB_PATH = ":memory:";
process.env.HOSTNAME = "";

import { describe, expect, test } from "bun:test";
import type { ResolvedFile } from "./container-config";

const { buildContainerCreateBody, createAndStartContainer } = await import("./docker");

const IMAGE = "cloudflare/cloudflared:latest";

describe("buildContainerCreateBody — command/entrypoint only when set", () => {
  const base: { imageTag: string; envVars: { key: string; value: string }[] } = {
    imageTag: IMAGE,
    envVars: [],
  };

  test("no command/entrypoint → neither key present (image default preserved)", () => {
    const body = buildContainerCreateBody(base);
    expect("Cmd" in body).toBe(false);
    expect("Entrypoint" in body).toBe(false);
  });

  test("command set → Cmd present; entrypoint still absent", () => {
    const body = buildContainerCreateBody({ ...base, command: ["tunnel", "run"] });
    expect(body.Cmd).toEqual(["tunnel", "run"]);
    expect("Entrypoint" in body).toBe(false);
  });

  test("entrypoint set → Entrypoint present", () => {
    const body = buildContainerCreateBody({ ...base, entrypoint: ["/bin/tini", "--"] });
    expect(body.Entrypoint).toEqual(["/bin/tini", "--"]);
  });

  test("both set → both present", () => {
    const body = buildContainerCreateBody({
      ...base,
      command: ["serve"],
      entrypoint: ["/entry.sh"],
    });
    expect(body.Cmd).toEqual(["serve"]);
    expect(body.Entrypoint).toEqual(["/entry.sh"]);
  });

  test("null command/entrypoint → treated as unset (no keys)", () => {
    const body = buildContainerCreateBody({ ...base, command: null, entrypoint: null });
    expect("Cmd" in body).toBe(false);
    expect("Entrypoint" in body).toBe(false);
  });

  test("empty-array command/entrypoint → NOT emitted (would clear image default)", () => {
    const body = buildContainerCreateBody({ ...base, command: [], entrypoint: [] });
    expect("Cmd" in body).toBe(false);
    expect("Entrypoint" in body).toBe(false);
  });
});

type Call = { method: string; path: string; body?: unknown };

function recordingFetch(): { calls: Call[]; fetchImpl: import("./docker").DockerFetch } {
  const calls: Call[] = [];
  const fetchImpl: import("./docker").DockerFetch = async (path, opts) => {
    calls.push({ method: opts?.method ?? "GET", path, body: opts?.body });
    if (path.includes("/containers/create")) {
      return new Response(JSON.stringify({ Id: "container0001" }), { status: 201 });
    }
    return new Response("", { status: 200 });
  };
  return { calls, fetchImpl };
}

function tarField(buf: Uint8Array, offset: number, len: number): string {
  let end = offset;
  while (end < offset + len && buf[end] !== 0) end++;
  return new TextDecoder().decode(buf.slice(offset, end));
}

describe("createAndStartContainer — file injection ordering and mode", () => {
  test("archive PUT happens BEFORE container start, with the file's mode in the tar header", async () => {
    const { calls, fetchImpl } = recordingFetch();
    const files: ResolvedFile[] = [
      { path: "/etc/ssl/tunnel.pem", content: "CERTDATA", mode: 0o600 },
    ];

    const id = await createAndStartContainer(
      IMAGE,
      "moor-tunnel",
      [{ key: "TUNNEL_TOKEN", value: "secret" }],
      [],
      "unless-stopped",
      {},
      [],
      {},
      { command: ["tunnel", "run"], files },
      fetchImpl,
    );
    expect(id).toBe("container0001");

    const archiveIdx = calls.findIndex((c) => c.method === "PUT" && c.path.includes("/archive"));
    const startIdx = calls.findIndex((c) => c.method === "POST" && c.path.endsWith("/start"));
    const createIdx = calls.findIndex((c) => c.path.includes("/containers/create"));

    expect(archiveIdx).toBeGreaterThanOrEqual(0);
    expect(startIdx).toBeGreaterThanOrEqual(0);

    expect(createIdx).toBeLessThan(archiveIdx);
    expect(archiveIdx).toBeLessThan(startIdx);

    const archiveCall = calls[archiveIdx];
    if (!archiveCall) throw new Error("expected archive call");
    expect(new URL(archiveCall.path, "http://docker").searchParams.get("copyUIDGID")).toBe("1");

    if (!(archiveCall.body instanceof Uint8Array)) throw new Error("expected tar body");
    const tar = archiveCall.body;
    expect(tar).toBeInstanceOf(Uint8Array);
    expect(tarField(tar, 0, 100)).toBe("etc/ssl/tunnel.pem");
    expect(Number.parseInt(tarField(tar, 100, 8), 8)).toBe(0o600);
  });

  test("Cmd is in the create body when command set, and the archive carries every file", async () => {
    const { calls, fetchImpl } = recordingFetch();
    const files: ResolvedFile[] = [
      { path: "/a.conf", content: "A", mode: 0o644 },
      { path: "/b.key", content: "B", mode: 0o600 },
    ];
    await createAndStartContainer(
      IMAGE,
      "moor-multi",
      [],
      [],
      "unless-stopped",
      {},
      [],
      {},
      { command: ["run"], files },
      fetchImpl,
    );

    const createCall = calls.find((c) => c.path.includes("/containers/create"));
    if (typeof createCall?.body !== "string") throw new Error("expected create body");
    const parsed: unknown = JSON.parse(createCall.body);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      throw new Error("expected create object");
    if (!("Cmd" in parsed)) throw new Error("expected Cmd");
    expect(parsed.Cmd).toEqual(["run"]);

    const archive = calls.filter((c) => c.method === "PUT" && c.path.includes("/archive"));
    expect(archive).toHaveLength(1);
    const [archiveCall] = archive;
    if (!(archiveCall?.body instanceof Uint8Array)) throw new Error("expected tar body");
    const tar = archiveCall.body;
    expect(tarField(tar, 0, 100)).toBe("a.conf");
    expect(Number.parseInt(tarField(tar, 100, 8), 8)).toBe(0o644);
  });

  test("no files and no command → no archive PUT, and create body omits Cmd/Entrypoint", async () => {
    const { calls, fetchImpl } = recordingFetch();
    await createAndStartContainer(
      IMAGE,
      "moor-plain",
      [],
      [],
      "unless-stopped",
      {},
      [],
      {},
      {},
      fetchImpl,
    );

    expect(calls.some((c) => c.path.includes("/archive"))).toBe(false);

    expect(calls.some((c) => c.path.includes("/containers/create"))).toBe(true);
    expect(calls.some((c) => c.method === "POST" && c.path.endsWith("/start"))).toBe(true);

    const createCall = calls.find((c) => c.path.includes("/containers/create"));
    if (typeof createCall?.body !== "string") throw new Error("expected create body");
    const parsed: unknown = JSON.parse(createCall.body);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      throw new Error("expected create object");
    const createBody = Object.fromEntries(Object.entries(parsed));
    expect("Cmd" in createBody).toBe(false);
    expect("Entrypoint" in createBody).toBe(false);
  });

  test("empty files array → no archive PUT (same as unset)", async () => {
    const { calls, fetchImpl } = recordingFetch();
    await createAndStartContainer(
      IMAGE,
      "moor-emptyfiles",
      [],
      [],
      "unless-stopped",
      {},
      [],
      {},
      { files: [] },
      fetchImpl,
    );
    expect(calls.some((c) => c.path.includes("/archive"))).toBe(false);
  });
});

test.each(["json-file", "journald", "unavailable"])(
  "app log rotation with Docker driver %s",
  async (driver) => {
    const { calls, fetchImpl } = recordingFetch();
    await createAndStartContainer(
      IMAGE,
      "moor-app",
      [],
      [],
      "unless-stopped",
      {},
      [],
      {},
      {},
      async (path, opts) => {
        if (path !== "/v1.44/info") return fetchImpl(path, opts);
        if (driver === "unavailable") throw new Error("info unavailable");
        return Response.json({ LoggingDriver: driver });
      },
    );
    const body = calls.find((c) => c.path.includes("/containers/create"))?.body;
    if (typeof body !== "string") throw new Error("expected create request");
    const config: unknown = JSON.parse(body);
    if (driver === "json-file") {
      expect(config).toHaveProperty("HostConfig.LogConfig", {
        Type: "json-file",
        Config: { "max-size": "10m", "max-file": "3" },
      });
    } else {
      expect(config).not.toHaveProperty("HostConfig.LogConfig");
    }
  },
);
