import { BuildKitProgress } from "./buildkit";
import { openBuildKitSession, type BuildKitSession } from "./buildkit-session";
import { writeError, writeLog, writeWarn } from "./log";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import type { ResolvedFile } from "./container-config";
import { createFrameParser, type FrameCallbacks } from "./docker-frame-parser";
import { buildKillScript, buildWrappedExecCmd, parseKillResult } from "./exec-kill";
import { parseImageRef } from "./image-ref";
import { redactCredentials, redactCredentialsInText, redactDockerBuildPath } from "./redact";
import { buildPullAuthHeaders } from "./registry-auth";
import { getCredentialByHostname } from "./registry-credentials-db";
import { buildTar } from "./tar";
import { isJsonObject, readJsonValue } from "./http";

export type DockerFetch = (
  path: string,
  opts?: RequestInit & { timeout?: number },
) => Promise<Response>;

function findSocket(): string {
  if (process.env.DOCKER_HOST) return process.env.DOCKER_HOST.replace("unix://", "");

  if (existsSync("/var/run/docker.sock")) return "/var/run/docker.sock";

  return `${homedir()}/.docker/run/docker.sock`;
}

export const SOCKET = findSocket();

export const LABEL_PROJECT_ID = "sh.moor.project_id";
export const LABEL_PROJECT_NAME = "sh.moor.project_name";

export function projectLabels(projectId: number, projectName: string): Record<string, string> {
  return {
    [LABEL_PROJECT_ID]: String(projectId),
    [LABEL_PROJECT_NAME]: projectName,
  };
}

const BUILD_TIMEOUT = 1_800_000;

function requiredString(value: unknown, field: string): string {
  if (!isJsonObject(value) || typeof value[field] !== "string") {
    throw new Error(`Docker response missing string field ${field}`);
  }
  return value[field];
}

function requiredNumber(value: unknown, field: string): number {
  if (!isJsonObject(value) || typeof value[field] !== "number") {
    throw new Error(`Docker response missing numeric field ${field}`);
  }
  return value[field];
}

type DockerFrame = { streamType: number; payload: Uint8Array };

function splitDockerFrames(raw: Uint8Array): DockerFrame[] {
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const frames: DockerFrame[] = [];
  let offset = 0;
  while (offset + 8 <= raw.length) {
    const streamType = view.getUint8(offset);
    const size = view.getUint32(offset + 4);
    offset += 8;
    frames.push({ streamType, payload: raw.slice(offset, offset + size) });
    offset += size;
  }
  return frames;
}

function decodeExecFrames(raw: Uint8Array): { stdout: string; stderr: string } {
  const decoder = new TextDecoder();
  let stdout = "";
  let stderr = "";
  for (const frame of splitDockerFrames(raw)) {
    const chunk = decoder.decode(frame.payload);
    if (frame.streamType === 1) stdout += chunk;
    else if (frame.streamType === 2) stderr += chunk;
  }
  return { stdout, stderr };
}

async function inspectExecExitCode(execId: string): Promise<number | null> {
  const res = await dockerFetch(`/v1.44/exec/${execId}/json`);
  if (!res.ok) {
    throw new Error(`Exec inspect failed: ${res.status} ${await res.text()}`);
  }
  const inspect = await readJsonValue(res);
  if (
    !isJsonObject(inspect) ||
    !(typeof inspect.ExitCode === "number" || inspect.ExitCode === null)
  ) {
    throw new Error("Exec inspect returned an invalid payload");
  }
  return inspect.ExitCode;
}

async function requiredExecExitCode(execId: string): Promise<number> {
  const exitCode = await inspectExecExitCode(execId);
  if (exitCode === null) throw new Error(`Exec ${execId} finished without an exit code`);
  return exitCode;
}

function requiredBoolean(value: unknown, field: string): boolean {
  if (!isJsonObject(value) || typeof value[field] !== "boolean") {
    throw new Error(`Docker response missing boolean field ${field}`);
  }
  return value[field];
}

async function dockerFetch(
  path: string,
  opts?: RequestInit & { timeout?: number },
): Promise<Response> {
  const { timeout = 30000, signal, ...init } = opts ?? {};

  const timeoutSignal = timeout > 0 ? AbortSignal.timeout(timeout) : null;
  let combinedSignal: AbortSignal | undefined;
  if (signal && timeoutSignal) {
    combinedSignal = AbortSignal.any([signal, timeoutSignal]);
  } else {
    combinedSignal = signal ?? timeoutSignal ?? undefined;
  }
  writeLog(`[docker-api] ${init.method || "GET"} ${redactDockerBuildPath(path)}`);
  const res = await fetch(`http://localhost${path}`, {
    ...init,
    unix: SOCKET,
    signal: combinedSignal,
  });
  writeLog(`[docker-api] → ${res.status} ${res.statusText}`);
  return res;
}

let cachedProject: string | null = null;
export async function getComposeProject(fetchImpl: DockerFetch = dockerFetch): Promise<string> {
  if (fetchImpl === dockerFetch && cachedProject) return cachedProject;
  const hostname = process.env.HOSTNAME;
  if (!hostname) throw new Error("HOSTNAME env var is empty - cannot self-inspect");
  const res = await fetchImpl(`/v1.44/containers/${hostname}/json`);
  if (!res.ok) {
    throw new Error(`Self-inspect failed (status ${res.status}); not running under compose?`);
  }
  const data = await readJsonValue(res);
  const config = isJsonObject(data) && isJsonObject(data.Config) ? data.Config : undefined;
  const labels = config && isJsonObject(config.Labels) ? config.Labels : undefined;
  const project =
    labels && typeof labels["com.docker.compose.project"] === "string"
      ? labels["com.docker.compose.project"]
      : undefined;
  if (!project) {
    throw new Error("com.docker.compose.project label missing on self");
  }
  if (fetchImpl === dockerFetch) cachedProject = project;
  return project;
}

export async function findCaddyContainerId(fetchImpl: DockerFetch = dockerFetch): Promise<string> {
  const project = await getComposeProject(fetchImpl);
  const filters = JSON.stringify({
    label: [`com.docker.compose.project=${project}`, "com.docker.compose.service=caddy"],
  });
  const res = await fetchImpl(`/v1.44/containers/json?filters=${encodeURIComponent(filters)}`);
  if (!res.ok) throw new Error(`Container list failed: ${res.status}`);
  const value = await readJsonValue(res);
  if (!Array.isArray(value) || value.length === 0 || !isJsonObject(value[0])) {
    throw new Error(`No caddy container found for compose project "${project}"`);
  }
  return requiredString(value[0], "Id");
}

export async function findDefaultNetworkName(
  fetchImpl: DockerFetch = dockerFetch,
): Promise<string> {
  const project = await getComposeProject(fetchImpl);
  const filters = JSON.stringify({
    label: [`com.docker.compose.project=${project}`, "com.docker.compose.network=default"],
  });
  const res = await fetchImpl(`/v1.44/networks?filters=${encodeURIComponent(filters)}`);
  if (!res.ok) throw new Error(`Network list failed: ${res.status}`);
  const value = await readJsonValue(res);
  if (!Array.isArray(value) || value.length === 0 || !isJsonObject(value[0])) {
    throw new Error(`No default compose network found for project "${project}"`);
  }
  return requiredString(value[0], "Name");
}

export async function getPublishedHostPorts(
  excludeContainerId?: string | null,
  fetchImpl: DockerFetch = dockerFetch,
): Promise<Set<number>> {
  const res = await fetchImpl("/v1.44/containers/json");
  if (!res.ok) throw new Error(`Container list failed: ${res.status}`);
  const value = await readJsonValue(res);
  if (!Array.isArray(value)) throw new Error("Invalid container list");
  const ports = new Set<number>();
  for (const container of value) {
    if (!isJsonObject(container) || (excludeContainerId && container.Id === excludeContainerId))
      continue;
    if (!Array.isArray(container.Ports)) continue;
    for (const mapping of container.Ports) {
      if (
        isJsonObject(mapping) &&
        mapping.Type === "tcp" &&
        typeof mapping.PublicPort === "number"
      ) {
        ports.add(mapping.PublicPort);
      }
    }
  }
  return ports;
}

function parseBuildLine(
  line: string,
  progress: BuildKitProgress,
): { text: string; error?: boolean } | null {
  try {
    const parsed: unknown = JSON.parse(line);
    if (!isJsonObject(parsed)) return null;
    if (typeof parsed.error === "string") return { text: `ERROR: ${parsed.error}\n`, error: true };
    if (parsed.id === "moby.buildkit.trace" && typeof parsed.aux === "string") {
      const text = progress.read(parsed.aux);
      return text ? { text } : null;
    }
    if (typeof parsed.stream === "string") return { text: parsed.stream };
    if (isJsonObject(parsed.aux) && typeof parsed.aux.ID === "string") {
      return { text: `Built image: ${parsed.aux.ID.slice(0, 19)}\n` };
    }

    if (parsed.status) {
      const id = typeof parsed.id === "string" ? `${parsed.id}: ` : "";

      if (parsed.progress) return null;
      return typeof parsed.status === "string" ? { text: `${id}${parsed.status}\n` } : null;
    }
  } catch {
    return { text: `${line}\n` };
  }
  return null;
}

export async function buildImageStreaming(
  cloneUrl: string,
  branch: string,
  dockerfile: string,
  tag: string,
  onLine: (text: string) => void,
  noCache = false,
  signal?: AbortSignal,
  fetchImpl: DockerFetch = dockerFetch,
  openSession: (signal?: AbortSignal) => Promise<BuildKitSession> = (sessionSignal) =>
    openBuildKitSession(SOCKET, sessionSignal),
): Promise<void> {
  const session = await openSession(signal);
  try {
    await streamBuild(
      { cloneUrl, branch, dockerfile, tag, noCache, sessionId: session.id },
      onLine,
      signal,
      fetchImpl,
    );
  } finally {
    session.close();
  }
}

type BuildRequest = {
  cloneUrl: string;
  branch: string;
  dockerfile: string;
  tag: string;
  noCache: boolean;
  sessionId: string;
};

async function streamBuild(
  { cloneUrl, branch, dockerfile, tag, noCache, sessionId }: BuildRequest,
  onLine: (text: string) => void,
  signal: AbortSignal | undefined,
  fetchImpl: DockerFetch,
): Promise<void> {
  const gitUrl = cloneUrl.endsWith(".git") ? cloneUrl : `${cloneUrl}.git`;
  const remote = `${gitUrl}#${branch}`;
  const params = new URLSearchParams({
    remote,
    t: tag,
    dockerfile,
    version: "2",
    session: sessionId,
    buildargs: JSON.stringify({ BUILDKIT_CONTEXT_KEEP_GIT_DIR: "1" }),
  });
  if (noCache) params.set("nocache", "true");
  writeLog(
    `[buildImageStreaming] remote=${redactCredentials(remote) ?? remote} tag=${tag} dockerfile=${dockerfile} nocache=${noCache}`,
  );

  const res = await fetchImpl(`/v1.44/build?${params}`, {
    method: "POST",
    timeout: BUILD_TIMEOUT,
    signal,
  });

  if (!res.ok) {
    const body = await res.text();

    throw new Error(redactCredentialsInText(`Docker build failed: ${res.status} ${body}`));
  }

  const safeEmit = (text: string): void => onLine(redactCredentialsInText(text));

  const progress = new BuildKitProgress();
  let buildError: string | null = null;
  let buffer = "";
  const reader = res.body?.getReader();
  if (!reader) return;

  const decoder = new TextDecoder();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    const lines = buffer.split("\n");
    buffer = lines.pop() || "";
    for (const line of lines) {
      if (!line) continue;
      const parsed = parseBuildLine(line, progress);
      if (parsed) {
        safeEmit(parsed.text);
        if (parsed.error) buildError = parsed.text;
      }
    }
  }
  if (buffer) {
    const parsed = parseBuildLine(buffer, progress);
    if (parsed) {
      safeEmit(parsed.text);
      if (parsed.error) buildError = parsed.text;
    }
  }

  const unfinished = progress.flush();
  if (unfinished) safeEmit(unfinished);

  if (buildError) throw new Error(redactCredentialsInText(buildError));
}

function parsePullLine(line: string): { text: string; error?: boolean } | null {
  try {
    const parsed: unknown = JSON.parse(line);
    if (!isJsonObject(parsed)) return null;
    if (typeof parsed.error === "string") return { text: `ERROR: ${parsed.error}\n`, error: true };
    if (typeof parsed.status === "string") {
      const id = typeof parsed.id === "string" ? `${parsed.id}: ` : "";

      if (parsed.progress) return null;
      return { text: `${id}${parsed.status}\n` };
    }
  } catch {
    return { text: `${line}\n` };
  }
  return null;
}

export async function pullImageStreaming(
  imageRef: string,
  onLine: (text: string) => void,
  signal?: AbortSignal,
  fetchImpl: DockerFetch = dockerFetch,
): Promise<void> {
  const parsed = parseImageRef(imageRef);
  const params = new URLSearchParams();
  params.set("fromImage", parsed.fromImage);
  if (parsed.tag !== null) params.set("tag", parsed.tag);

  try {
    const versionRes = await fetchImpl("/v1.44/version");
    if (versionRes.ok) {
      const version = await readJsonValue(versionRes);
      const os = isJsonObject(version) && typeof version.Os === "string" ? version.Os : null;
      const arch = isJsonObject(version) && typeof version.Arch === "string" ? version.Arch : null;
      if (os && arch) params.set("platform", `${os}/${arch}`);
    }
  } catch {}

  const credential = getCredentialByHostname(parsed.registryHost);
  const authHeaders = buildPullAuthHeaders(parsed, credential);

  writeLog(
    `[pullImageStreaming] fromImage=${parsed.fromImage} tag=${parsed.tag ?? "(digest)"} platform=${params.get("platform") ?? "auto"} auth=${credential ? `host=${parsed.registryHost}` : "anonymous"}`,
  );

  const res = await fetchImpl(`/v1.44/images/create?${params}`, {
    method: "POST",
    headers: authHeaders,
    timeout: BUILD_TIMEOUT,
    signal,
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Docker pull failed: ${res.status} ${body}`);
  }

  let pullError: string | null = null;
  let buffer = "";
  const reader = res.body?.getReader();
  if (!reader) return;

  const decoder = new TextDecoder();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    const lines = buffer.split("\n");
    buffer = lines.pop() || "";
    for (const line of lines) {
      if (!line) continue;
      const parsed = parsePullLine(line);
      if (parsed) {
        onLine(parsed.text);
        if (parsed.error) pullError = parsed.text;
      }
    }
  }
  if (buffer) {
    const parsed = parsePullLine(buffer);
    if (parsed) {
      onLine(parsed.text);
      if (parsed.error) pullError = parsed.text;
    }
  }

  if (pullError) throw new Error(pullError);
}

export async function startOrCleanup(
  id: string,
  start: () => Promise<void>,
  remove: (id: string) => Promise<void> = removeContainer,
): Promise<void> {
  try {
    await start();
  } catch (startErr) {
    try {
      await remove(id);
      writeWarn(
        `[createContainer] removed orphaned container ${id.slice(0, 12)} after a failed start`,
      );
    } catch (cleanupErr) {
      const m = cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr);
      writeWarn(
        `[createContainer] could not remove container ${id.slice(0, 12)} after a failed start: ${m} (original error preserved)`,
      );
    }
    throw startErr;
  }
}

export type ContainerExtras = {
  replaceContainerId?: string | null;
  command?: string[] | null;
  entrypoint?: string[] | null;
  files?: ResolvedFile[];
};

export function buildContainerCreateBody(opts: {
  imageTag: string;
  envVars: { key: string; value: string }[];
  ports?: { host_port: number; container_port: number }[];
  restartPolicy?: string;
  limits?: { memoryLimitMb?: number | null; cpus?: number | null };
  volumes?: Array<{ docker_name: string; target: string }>;
  labels?: Record<string, string>;
  command?: string[] | null;
  entrypoint?: string[] | null;
  networkName?: string | null;
  rotateJsonLogs?: boolean;
}): Record<string, unknown> {
  const ports = opts.ports ?? [];
  const limits = opts.limits ?? {};
  const volumes = opts.volumes ?? [];

  const exposedPorts: Record<string, object> = {};
  const portBindings: Record<string, { HostIp: string; HostPort: string }[]> = {};
  for (const { host_port, container_port } of ports) {
    const key = `${container_port}/tcp`;
    exposedPorts[key] = {};
    portBindings[key] = [{ HostIp: "127.0.0.1", HostPort: String(host_port) }];
  }

  const hostConfig: Record<string, unknown> = {
    RestartPolicy: { Name: opts.restartPolicy ?? "unless-stopped" },
    PortBindings: portBindings,
  };
  if (opts.rotateJsonLogs) {
    hostConfig.LogConfig = { Type: "json-file", Config: { "max-size": "10m", "max-file": "3" } };
  }
  if (opts.networkName) hostConfig.NetworkMode = opts.networkName;
  if (limits.memoryLimitMb != null) {
    const bytes = limits.memoryLimitMb * 1024 * 1024;
    hostConfig.Memory = bytes;
    hostConfig.MemorySwap = bytes;
  }
  if (limits.cpus != null) {
    hostConfig.NanoCpus = Math.round(limits.cpus * 1e9);
  }

  if (volumes.length > 0) {
    hostConfig.Mounts = volumes.map((v) => ({
      Type: "volume",
      Source: v.docker_name,
      Target: v.target,
    }));
  }

  const body: Record<string, unknown> = {
    Image: opts.imageTag,
    Env: opts.envVars.map((e) => `${e.key}=${e.value}`),
    ExposedPorts: exposedPorts,
    Labels: opts.labels ?? {},
    HostConfig: hostConfig,
  };

  if (opts.command && opts.command.length > 0) body.Cmd = opts.command;
  if (opts.entrypoint && opts.entrypoint.length > 0) body.Entrypoint = opts.entrypoint;
  return body;
}

export async function putContainerArchive(
  containerId: string,
  files: ResolvedFile[],
  fetchImpl: DockerFetch = dockerFetch,
): Promise<void> {
  const tar = buildTar(
    files.map((f) => ({ name: f.path.replace(/^\/+/, ""), content: f.content, mode: f.mode })),
  );
  const res = await fetchImpl(`/v1.44/containers/${containerId}/archive?path=/&copyUIDGID=1`, {
    method: "PUT",
    headers: { "Content-Type": "application/x-tar" },

    body: Buffer.from(tar),
  });
  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Container file injection failed (${res.status}): ${err}`);
  }
  writeLog(`[createContainer] injected ${files.length} file(s) into ${containerId.slice(0, 12)}`);
}

async function findAppNetworkName(fetchImpl: DockerFetch): Promise<string | null> {
  try {
    await getComposeProject(fetchImpl);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    writeWarn(
      `[createContainer] not running under compose; using Docker's default network: ${msg}`,
    );
    return null;
  }
  return findDefaultNetworkName(fetchImpl);
}

async function usesJsonFileLogs(fetchImpl: DockerFetch): Promise<boolean> {
  try {
    const response = await fetchImpl("/v1.44/info", { timeout: 5000 });
    if (!response.ok) throw new Error(`Docker info returned ${response.status}`);
    return requiredString(await readJsonValue(response), "LoggingDriver") === "json-file";
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    writeWarn(
      `[createContainer] couldn't detect Docker's logging driver, using daemon defaults: ${msg}`,
    );
    return false;
  }
}

export async function createAndStartContainer(
  imageTag: string,
  name: string,
  envVars: { key: string; value: string }[],
  ports: { host_port: number; container_port: number }[] = [],
  restartPolicy = "unless-stopped",
  limits: { memoryLimitMb?: number | null; cpus?: number | null } = {},
  volumes: Array<{ docker_name: string; target: string }> = [],
  labels: Record<string, string> = {},
  extras: ContainerExtras = {},

  fetchImpl: DockerFetch = dockerFetch,
): Promise<string> {
  const files = extras.files ?? [];
  writeLog(
    `[createContainer] image=${imageTag} name=${name} envVars=${envVars.length} ports=${ports.length} mem_mb=${limits.memoryLimitMb ?? ""} cpus=${limits.cpus ?? ""} volumes=${volumes.length} cmd=${extras.command ? extras.command.length : ""} entrypoint=${extras.entrypoint ? extras.entrypoint.length : ""} files=${files.length}`,
  );

  const networkName = await findAppNetworkName(fetchImpl);
  const rotateJsonLogs = await usesJsonFileLogs(fetchImpl);

  if (extras.replaceContainerId !== undefined) {
    await removeContainerWithFetch(name, fetchImpl);
    if (extras.replaceContainerId)
      await removeContainerWithFetch(extras.replaceContainerId, fetchImpl);
  }

  const body = buildContainerCreateBody({
    imageTag,
    envVars,
    ports,
    restartPolicy,
    limits,
    volumes,
    labels,
    command: extras.command,
    entrypoint: extras.entrypoint,
    networkName,
    rotateJsonLogs,
  });

  const createRes = await fetchImpl(`/v1.44/containers/create?name=${name}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  if (!createRes.ok) {
    const err = await createRes.text();
    throw new Error(`Container create failed: ${err}`);
  }

  const Id = requiredString(await readJsonValue(createRes), "Id");

  await startOrCleanup(
    Id,
    async () => {
      if (files.length > 0) {
        await putContainerArchive(Id, files, fetchImpl);
      }

      await startContainer(Id, fetchImpl);
    },
    async (containerId) => removeContainerWithFetch(containerId, fetchImpl),
  );

  return Id;
}

export async function startContainer(
  id: string,
  fetchImpl: DockerFetch = dockerFetch,
): Promise<void> {
  const res = await fetchImpl(`/v1.44/containers/${id}/start`, { method: "POST" });
  if (!res.ok && res.status !== 304) throw new Error(`Container start failed: ${await res.text()}`);
}

export async function renameContainer(id: string, name: string): Promise<void> {
  const res = await dockerFetch(`/v1.44/containers/${id}/rename?name=${encodeURIComponent(name)}`, {
    method: "POST",
  });
  if (!res.ok) throw new Error(`Container rename failed: ${await res.text()}`);
}

export async function stopContainer(containerId: string): Promise<{ wasRunning: boolean }> {
  writeLog(`[stopContainer] stopping ${containerId.slice(0, 12)}...`);
  const res = await dockerFetch(`/v1.44/containers/${containerId}/stop?t=10`, {
    method: "POST",
    timeout: 30000,
  });
  writeLog(`[stopContainer] response: ${res.status} ${res.statusText}`);

  if (!res.ok && res.status !== 304 && res.status !== 404) {
    const err = await res.text();
    writeError(`[stopContainer] error body: ${err}`);
    throw new Error(`Container stop failed (${res.status}): ${err}`);
  }
  return { wasRunning: res.ok };
}

export async function removeContainer(containerId: string): Promise<void> {
  await removeContainerWithFetch(containerId, dockerFetch);
}

async function removeContainerWithFetch(
  containerId: string,
  fetchImpl: DockerFetch,
): Promise<void> {
  writeLog(`[removeContainer] removing ${containerId.slice(0, 12)}...`);
  const res = await fetchImpl(`/v1.44/containers/${containerId}?force=true`, {
    method: "DELETE",
  });

  if (!res.ok && res.status !== 404) {
    const err = await res.text();
    throw new Error(`removeContainer failed (${res.status}): ${err}`);
  }
}

export async function removeVolume(
  name: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  writeLog(`[removeVolume] removing ${name}`);
  const del = await dockerFetch(`/v1.44/volumes/${encodeURIComponent(name)}?force=true`, {
    method: "DELETE",
  });
  if (del.ok || del.status === 404) return { ok: true };
  const text = await del.text();
  writeError(`[removeVolume] failed name=${name} status=${del.status} body=${text}`);
  return { ok: false, error: text };
}

export const EXEC_TIMEOUT_DEFAULT_MS = 600_000;
export const EXEC_TIMEOUT_MIN_MS = 1_000;
export const EXEC_TIMEOUT_MAX_MS = 3_600_000;

type ExecTracking = { containerId: string; pidFile: string };
const trackedExecs = new Map<string, ExecTracking>();

export class ExecTimeoutError extends Error {
  readonly timeout_ms: number;
  readonly killSentTo: string | null;
  readonly liveAfterKill: number;
  constructor(timeout_ms: number, killSentTo: string | null, liveAfterKill: number) {
    let detail: string;
    if (killSentTo === null) {
      detail =
        "could not locate process to kill — workload may still be running inside the container";
    } else if (liveAfterKill > 0) {
      detail = `kill attempted on pid ${killSentTo} but ${liveAfterKill} descendant process(es) still running`;
    } else {
      detail = `process tree terminated (pid ${killSentTo})`;
    }
    super(`Exec timed out after ${timeout_ms}ms; ${detail}`);
    this.name = "ExecTimeoutError";
    this.timeout_ms = timeout_ms;
    this.killSentTo = killSentTo;
    this.liveAfterKill = liveAfterKill;
  }
}

async function execRaw(
  containerId: string,
  command: string,
  timeoutMs = 10_000,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const create = await dockerFetch(`/v1.44/containers/${containerId}/exec`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      Cmd: ["sh", "-c", command],
      AttachStdout: true,
      AttachStderr: true,
    }),
  });
  if (!create.ok) throw new Error(`Exec create failed: ${await create.text()}`);
  const Id = requiredString(await readJsonValue(create), "Id");

  const start = await dockerFetch(`/v1.44/exec/${Id}/start`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ Detach: false }),
    timeout: timeoutMs,
  });
  if (!start.ok) throw new Error(`Exec start failed: ${await start.text()}`);

  const { stdout, stderr } = decodeExecFrames(new Uint8Array(await start.arrayBuffer()));
  return { stdout, stderr, exitCode: await requiredExecExitCode(Id) };
}

export async function execInContainer(
  containerId: string,
  command: string,
  opts?: {
    signal?: AbortSignal;
    onExecId?: (id: string) => void;
    timeout_ms?: number;
    output?: FrameCallbacks;
  },
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const timeout = opts?.timeout_ms ?? EXEC_TIMEOUT_DEFAULT_MS;
  const killToken = crypto.randomUUID();
  const pidFile = `/tmp/.moor-exec-${killToken}.pid`;
  writeLog(
    `[execInContainer] container=${containerId.slice(0, 12)} cmd="${command}" timeout_ms=${timeout} kill_token=${killToken}`,
  );

  const createRes = await dockerFetch(`/v1.44/containers/${containerId}/exec`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      Cmd: buildWrappedExecCmd(command, pidFile),
      AttachStdout: true,
      AttachStderr: true,
    }),
  });

  if (!createRes.ok) throw new Error(`Exec create failed: ${await createRes.text()}`);
  const Id = requiredString(await readJsonValue(createRes), "Id");

  trackedExecs.set(Id, { containerId, pidFile });
  opts?.onExecId?.(Id);

  const ac = new AbortController();
  const userAbort = () => ac.abort();
  opts?.signal?.addEventListener("abort", userAbort, { once: true });

  let timedOut = false;
  let killResult: { sentTo: string | null; live: number } = { sentTo: null, live: 0 };

  let killDoneResolve: () => void = () => {};
  const killDone = new Promise<void>((r) => {
    killDoneResolve = r;
  });
  const timeoutHandle = setTimeout(async () => {
    timedOut = true;
    try {
      killResult = await runKill(containerId, pidFile);
    } catch (e) {
      writeWarn("[execInContainer] kill on timeout failed:", e);
    } finally {
      killDoneResolve();
      ac.abort();
    }
  }, timeout);

  async function timeoutError(): Promise<ExecTimeoutError> {
    await killDone;
    return new ExecTimeoutError(timeout, killResult.sentTo, killResult.live);
  }

  try {
    const startRes = await dockerFetch(`/v1.44/exec/${Id}/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ Detach: false }),
      signal: ac.signal,
      timeout: 0,
    });

    if (!startRes.ok) {
      if (timedOut) throw await timeoutError();
      throw new Error(`Exec start failed: ${await startRes.text()}`);
    }

    if (opts?.output) {
      const pump = createFrameParser(opts.output);
      const reader = startRes.body?.getReader();
      while (reader) {
        const chunk = await reader.read();
        if (chunk.done) break;
        pump(chunk.value);
      }
      if (timedOut) throw await timeoutError();
      return { exitCode: await requiredExecExitCode(Id), stdout: "", stderr: "" };
    }
    const raw = new Uint8Array(await startRes.arrayBuffer());
    if (timedOut) throw await timeoutError();

    const { stdout, stderr } = decodeExecFrames(raw);
    return { exitCode: await requiredExecExitCode(Id), stdout, stderr };
  } catch (e) {
    if (timedOut) throw await timeoutError();
    throw e;
  } finally {
    clearTimeout(timeoutHandle);
    opts?.signal?.removeEventListener("abort", userAbort);
    trackedExecs.delete(Id);

    if (!timedOut) {
      execRaw(containerId, `rm -f ${pidFile}`, 5_000).catch(() => {});
    }
  }
}

async function runKill(
  containerId: string,
  pidFile: string,
): Promise<{ sentTo: string | null; live: number }> {
  const { stdout } = await execRaw(containerId, buildKillScript(pidFile), 15_000);
  return parseKillResult(stdout);
}

export async function execInContainerStreaming(
  containerId: string,
  command: string,
  callbacks: {
    onStdout: (bytes: Uint8Array) => void;
    onStderr: (bytes: Uint8Array) => void;
  },
  opts?: { signal?: AbortSignal; onExecId?: (id: string) => void },
): Promise<{ exitCode: number | null }> {
  const killToken = crypto.randomUUID();
  const pidFile = `/tmp/.moor-exec-${killToken}.pid`;
  writeLog(
    `[execInContainerStreaming] container=${containerId.slice(0, 12)} cmd="${command}" kill_token=${killToken}`,
  );

  const createRes = await dockerFetch(`/v1.44/containers/${containerId}/exec`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      Cmd: buildWrappedExecCmd(command, pidFile),
      AttachStdout: true,
      AttachStderr: true,
    }),
  });
  if (!createRes.ok) throw new Error(`Exec create failed: ${await createRes.text()}`);
  const Id = requiredString(await readJsonValue(createRes), "Id");

  trackedExecs.set(Id, { containerId, pidFile });
  opts?.onExecId?.(Id);

  let cleanCompletion = false;
  try {
    const startRes = await dockerFetch(`/v1.44/exec/${Id}/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ Detach: false }),
      signal: opts?.signal,
      timeout: 0,
    });
    if (!startRes.ok) throw new Error(`Exec start failed: ${await startRes.text()}`);

    const parser = createFrameParser(callbacks);
    const reader = startRes.body?.getReader();
    if (!reader) {
      cleanCompletion = true;
      return { exitCode: await inspectExecExitCode(Id) };
    }

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        parser(value);
      }
    } catch (e) {
      if (opts?.signal?.aborted) return { exitCode: null };
      throw e;
    }

    cleanCompletion = true;
    return { exitCode: await inspectExecExitCode(Id) };
  } finally {
    trackedExecs.delete(Id);
    if (cleanCompletion) {
      execRaw(containerId, `rm -f ${pidFile}`, 5_000).catch(() => {});
    }
  }
}

export async function getImageExposedPorts(imageTag: string): Promise<number[]> {
  const res = await dockerFetch(`/v1.44/images/${encodeURIComponent(imageTag)}/json`);
  if (!res.ok) throw new Error(`Image inspect failed (${res.status}): ${await res.text()}`);
  const data = await readJsonValue(res);
  const config = isJsonObject(data) && isJsonObject(data.Config) ? data.Config : undefined;
  const exposed = config && isJsonObject(config.ExposedPorts) ? config.ExposedPorts : undefined;
  if (!exposed) return [];
  return Object.keys(exposed)
    .map((k) => Number.parseInt(k, 10))
    .filter((n) => !Number.isNaN(n));
}

export type LogsFetchResult =
  | { ok: true; logs: string; lastTimestamp: number }
  | { ok: false; kind: "missing" }
  | { ok: false; kind: "error"; message: string };

export function parseDockerLogsBody(
  raw: Uint8Array,
  sinceParam: number,
): { logs: string; lastTimestamp: number } {
  const decoder = new TextDecoder();
  let output = "";
  for (const frame of splitDockerFrames(raw)) {
    output += decoder.decode(frame.payload);
  }

  let lastTimestamp = sinceParam || 0;
  const lines = output.split("\n");
  const cleaned = lines.map((line) => {
    const match = line.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z)\s(.*)/);
    const stamp = match?.[1];
    const message = match?.[2];
    if (stamp !== undefined && message !== undefined) {
      const ts = Math.ceil(new Date(stamp).getTime() / 1000);
      if (ts > lastTimestamp) lastTimestamp = ts;
      return message;
    }
    return line;
  });
  return { logs: cleaned.join("\n"), lastTimestamp };
}

export type LogsFetcher = (path: string) => Promise<Response>;

export async function getContainerLogs(
  containerId: string,
  opts: { tail?: number; since?: number } = {},
  fetcher: LogsFetcher = dockerFetch,
): Promise<LogsFetchResult> {
  const params = new URLSearchParams({
    stdout: "true",
    stderr: "true",
    timestamps: "true",
  });
  if (opts.tail !== undefined) params.set("tail", String(opts.tail));
  if (opts.since !== undefined) params.set("since", String(opts.since));

  let res: Response;
  try {
    res = await fetcher(`/v1.44/containers/${containerId}/logs?${params}`);
  } catch (e) {
    return { ok: false, kind: "error", message: e instanceof Error ? e.message : String(e) };
  }

  if (res.status === 404) return { ok: false, kind: "missing" };
  if (!res.ok) {
    const body = await res.text();
    return { ok: false, kind: "error", message: `Container logs failed: ${res.status} ${body}` };
  }

  try {
    const raw = new Uint8Array(await res.arrayBuffer());
    return { ok: true, ...parseDockerLogsBody(raw, opts.since || 0) };
  } catch (e) {
    return {
      ok: false,
      kind: "error",
      message: `Container logs parse failed: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
}

export async function inspectExec(
  execId: string,
): Promise<{ Running: boolean; Pid: number } | null> {
  try {
    const res = await dockerFetch(`/v1.44/exec/${execId}/json`);
    if (!res.ok) return null;
    const value = await readJsonValue(res);
    return {
      Running: requiredBoolean(value, "Running"),
      Pid: requiredNumber(value, "Pid"),
    };
  } catch {
    return null;
  }
}

export async function killExec(
  execId: string,
): Promise<{ ok: boolean; sentTo: string | null; live: number }> {
  const tracking = trackedExecs.get(execId);
  if (!tracking) {
    const data = await inspectExec(execId);
    if (!data?.Running) return { ok: true, sentTo: null, live: 0 };

    return { ok: false, sentTo: null, live: 0 };
  }
  try {
    const result = await runKill(tracking.containerId, tracking.pidFile);
    return {
      ok: result.sentTo !== null && result.live === 0,
      sentTo: result.sentTo,
      live: result.live,
    };
  } catch {
    return { ok: false, sentTo: null, live: 0 };
  }
}
