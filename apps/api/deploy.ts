import { writeError, writeLog } from "./log";
import { classifyBuildError } from "./build-error-classifier";
import { activeBuildRuns, BuildRun } from "./build-runs";
import { syncCaddyRoutes } from "./caddy";
import { parseStringArray, type ResolvedFile } from "./container-config";
import db from "./db";
import {
  buildImageStreaming,
  createAndStartContainer,
  projectLabels,
  pullImageStreaming,
  stopContainer,
} from "./docker";
import { requireNotDraining } from "./drain";
import { validateGithubUrl } from "./github-url";
import { errorResponse, responseErrorMessage } from "./http";
import { autoDetectPorts, getProjectPorts } from "./ports";
import { redactCredentials, redactCredentialsInText } from "./redact";
import { getResolvedProjectFiles } from "./routes/files";
import { getProjectVolumes } from "./routes/volumes";
import { type ResolveFailure, resolveCredentialForBuild } from "./source-credential-resolver";
import {
  type Inspector,
  parseContainerState,
  realInspect,
  reconcileProjectStatusAfterInterrupt,
  recordLiveStop,
  refreshLiveState,
  setProjectRecordedStatus,
} from "./status-reconciler";
import { type StartupResult, waitForStartup } from "./startup-check";

export type Project = {
  id: number;
  name: string;
  github_url: string | null;
  docker_image: string | null;
  branch: string;
  dockerfile: string;
  image_tag: string | null;
  container_id: string | null;
  status: string;
  domain: string | null;
  domain_port: number | null;
  restart_policy: string;
  memory_limit_mb: number | null;
  cpus: number | null;
  source_credential_id: number | null;

  command: string | null;
  entrypoint: string | null;
};

type EnvVar = { key: string; value: string };
type PortBinding = { host_port: number; container_port: number };
type VolumeMount = { docker_name: string; target: string };
type ProjectLifecycleState = Pick<Project, "image_tag" | "container_id">;

type ContainerStartConfig = {
  envs: EnvVar[];
  ports: PortBinding[];
  volumes: VolumeMount[];
  labels: Record<string, string>;
  extras: {
    command: string[] | null;
    entrypoint: string[] | null;
    files: ResolvedFile[];
  };
};

export type ProjectActionResult =
  | { kind: "response"; response: Response }
  | { kind: "json"; body: unknown; status?: number }
  | {
      kind: "stream";
      stream: ReadableStream<Uint8Array>;
      completion?: Promise<void>;
      runId?: number;
    };

export function drainProjectAction(
  result: Extract<ProjectActionResult, { kind: "stream" }>,
  finalize?: () => void,
): void {
  void (async () => {
    try {
      await result.stream.pipeTo(new WritableStream());
    } catch (error) {
      writeError("[deploy] background stream failed", error);
    } finally {
      try {
        await result.completion;
      } catch (error) {
        writeError("[deploy] background deployment failed", error);
      } finally {
        finalize?.();
      }
    }
  })();
}

export type DeployProjectInput = {
  noCache: boolean;
  lifecycleLockHeld?: boolean;
};

export type RestartProjectInput = {
  lifecycleLockHeld?: boolean;
};

type StartProjectInput = {
  replaceRunning?: boolean;
};

export type BuildRunLike = {
  readonly id: number;
  readonly abort: AbortController;
  appendStdout(text: string): void;
  appendStderr(text: string): void;
  markStreamingDone(): void;
  finalize(exitCode: number): void;
};

export type DeployDeps = {
  requireNotDraining: () => Response | null;
  resolveCredentialForBuild: typeof resolveCredentialForBuild;
  setProjectRecordedStatus: typeof setProjectRecordedStatus;
  reconcileProjectStatusAfterInterrupt: typeof reconcileProjectStatusAfterInterrupt;
  createBuildRun: (projectId: number) => BuildRunLike;
  buildImageStreaming: typeof buildImageStreaming;
  pullImageStreaming: typeof pullImageStreaming;
  autoDetectPorts: (projectId: number, imageTag: string, force?: boolean) => Promise<PortBinding[]>;
  listEnvVars: (projectId: number) => EnvVar[];
  getProjectPorts: (projectId: number) => PortBinding[];
  getProjectVolumes: (projectId: number) => VolumeMount[];
  getResolvedProjectFiles: (projectId: number, envs: EnvVar[]) => ResolvedFile[];
  createAndStartContainer: typeof createAndStartContainer;
  stopContainer: typeof stopContainer;
  recordLiveStop: (projectId: number, containerId: string, wasRunning: boolean) => Promise<void>;
  inspectContainer: Inspector;
  refreshLiveState: (projectId: number, containerId: string) => Promise<void>;
  waitForStartup: (projectId: number, containerId: string) => Promise<StartupResult>;
  getProjectLifecycleState: (project: Project) => ProjectLifecycleState | null;
  syncCaddyRoutes: typeof syncCaddyRoutes;
  updateProjectImageTag: (projectId: number, imageTag: string) => void;
  updateProjectContainerId: (projectId: number, containerId: string) => void;
  now: () => number;
};

function makeDefaultDeps(): DeployDeps {
  return {
    requireNotDraining,
    resolveCredentialForBuild,
    setProjectRecordedStatus,
    reconcileProjectStatusAfterInterrupt,
    createBuildRun: (projectId) => new BuildRun(projectId),
    buildImageStreaming,
    pullImageStreaming,
    autoDetectPorts,
    listEnvVars: (projectId) =>
      db
        .query<EnvVar, import("bun:sqlite").SQLQueryBindings[]>(
          "SELECT key, value FROM env_vars WHERE project_id = ?",
        )
        .all(projectId),
    getProjectPorts,
    getProjectVolumes,
    getResolvedProjectFiles,
    createAndStartContainer,
    stopContainer,
    recordLiveStop,
    inspectContainer: realInspect,
    refreshLiveState,
    waitForStartup,
    getProjectLifecycleState: (project) =>
      db
        .query<ProjectLifecycleState, import("bun:sqlite").SQLQueryBindings[]>(
          "SELECT image_tag, container_id FROM projects WHERE id = ?",
        )
        .get(project.id),
    syncCaddyRoutes,
    updateProjectImageTag: (projectId, imageTag) => {
      db.query("UPDATE projects SET image_tag = ? WHERE id = ?").run(imageTag, projectId);
    },
    updateProjectContainerId: (projectId, containerId) => {
      db.query(
        `UPDATE projects
         SET container_id = ?, live_status = NULL, live_exit_code = NULL,
             live_checked_at = NULL, live_error = NULL
         WHERE id = ?`,
      ).run(containerId, projectId);
    },
    now: () => Date.now(),
  };
}

function makeDeployDeps(partialDeps?: Partial<DeployDeps>): DeployDeps {
  return { ...makeDefaultDeps(), ...partialDeps };
}

const projectLifecycleTails = new Map<string, Promise<void>>();

async function acquireLifecycleLock(key: string): Promise<() => void> {
  const previous = projectLifecycleTails.get(key) ?? Promise.resolve();
  let release: () => void = () => {};
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  projectLifecycleTails.set(key, current);

  await previous;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    release();
    if (projectLifecycleTails.get(key) === current) {
      projectLifecycleTails.delete(key);
    }
  };
}

export function acquireProjectLifecycleLock(projectId: number): Promise<() => void> {
  return acquireLifecycleLock(`id:${projectId}`);
}

export function acquireProjectNameLifecycleLock(projectName: string): Promise<() => void> {
  return acquireLifecycleLock(`name:${projectName}`);
}

export async function withProjectLifecycleLock<T>(
  projectId: number,
  run: () => Promise<T> | T,
): Promise<T> {
  const release = await acquireProjectLifecycleLock(projectId);
  try {
    return await run();
  } finally {
    release();
  }
}

export async function withProjectLifecycleLocks<T>(
  project: Pick<Project, "id" | "name">,
  run: () => Promise<T> | T,
): Promise<T> {
  const releaseName = await acquireProjectNameLifecycleLock(project.name);
  const releaseId = await acquireProjectLifecycleLock(project.id);
  try {
    return await run();
  } finally {
    releaseId();
    releaseName();
  }
}

function refreshProjectLifecycleState(project: Project, deps: DeployDeps): Project | null {
  const latest = deps.getProjectLifecycleState(project);
  return latest === null ? null : { ...project, ...latest };
}

function resolverFailureResult(failure: ResolveFailure): ProjectActionResult {
  return { kind: "json", body: failure, status: 400 };
}

function errorResult(message: string, status: number): ProjectActionResult {
  return { kind: "response", response: errorResponse(message, status) };
}

export function buildErrorResponse(message: string): Response {
  const code = classifyBuildError(message);
  if (code !== "unknown") {
    return Response.json({ code, message }, { status: 401 });
  }
  return errorResponse(message, 500);
}

export function buildErrorEvents(
  message: string,
): Array<
  | { event: "structured-error"; data: { code: string; message: string } }
  | { event: "error"; data: string }
> {
  const code = classifyBuildError(message);
  const events: ReturnType<typeof buildErrorEvents> = [];
  if (code !== "unknown") {
    events.push({ event: "structured-error", data: { code, message } });
  }
  events.push({ event: "error", data: message });
  return events;
}

function buildErrorResult(message: string): ProjectActionResult {
  const code = classifyBuildError(message);
  if (code !== "unknown") {
    return { kind: "json", body: { code, message }, status: 401 };
  }
  return errorResult(message, 500);
}

function buildContainerStartConfig(
  project: Project,
  deps: DeployDeps,
  envs = deps.listEnvVars(project.id),
  ports = deps.getProjectPorts(project.id),
): ContainerStartConfig {
  return {
    envs,
    ports,
    volumes: deps.getProjectVolumes(project.id),
    labels: projectLabels(project.id, project.name),
    extras: {
      command: parseStringArray(project.command),
      entrypoint: parseStringArray(project.entrypoint),
      files: deps.getResolvedProjectFiles(project.id, envs),
    },
  };
}

async function createStartAndRecord(
  project: Project,
  imageTag: string,
  deps: DeployDeps,
  config = buildContainerStartConfig(project, deps),
): Promise<string> {
  const containerId = await deps.createAndStartContainer(
    imageTag,
    `moor-${project.name}`,
    config.envs,
    config.ports,
    project.restart_policy,
    { memoryLimitMb: project.memory_limit_mb, cpus: project.cpus },
    config.volumes,
    config.labels,
    config.extras,
  );
  deps.updateProjectContainerId(project.id, containerId);
  deps.setProjectRecordedStatus(project.id, "running", containerId);

  if (project.domain) {
    await deps.syncCaddyRoutes();
  }

  return containerId;
}

function activeBuildConflict(project: Project): ProjectActionResult | null {
  for (const active of activeBuildRuns.values()) {
    if (active.projectId === project.id) {
      return {
        kind: "json",
        body: {
          ok: false,
          code: "deployment_in_progress",
          project_id: project.id,
          project_name: project.name,
          status: "building",
          message:
            "A deployment is already running for this project. Inspect its latest run before retrying.",
        },
        status: 409,
      };
    }
  }

  return null;
}

export async function deployProject(
  project: Project,
  input: DeployProjectInput,
  partialDeps?: Partial<DeployDeps>,
): Promise<ProjectActionResult> {
  const deps = makeDeployDeps(partialDeps);

  const drained = deps.requireNotDraining();
  if (drained) return { kind: "response", response: drained };
  const conflict = activeBuildConflict(project);
  if (conflict) return conflict;

  const noCache = input.noCache;
  const dockerImage = project.docker_image;
  const isImageProject = !!dockerImage;
  writeLog(
    `[run] starting run for project ${project.name} (id=${project.id}) type=${isImageProject ? "image" : "github"} nocache=${noCache}`,
  );

  if (!project.github_url && !project.docker_image) {
    if (project.image_tag) {
      writeLog("[run] no source, starting existing image");
      return input.lifecycleLockHeld
        ? startProjectAfterDrainCheck(project, deps)
        : startProject(project, deps, { replaceRunning: true });
    }
    writeLog("[run] no source or image_tag — nothing to do");
    return errorResult("No GitHub URL or Docker image configured", 400);
  }

  if (project.github_url) {
    const urlError = validateGithubUrl(project.github_url);
    if (urlError) return errorResult(urlError, 400);
  }

  let resolvedCloneUrl: string | null = null;
  let resolvedCredentialId: number | null = null;
  if (!isImageProject && project.github_url) {
    const resolved = deps.resolveCredentialForBuild(
      project.github_url,
      project.source_credential_id ?? undefined,
    );
    if (!resolved.ok) {
      return resolverFailureResult(resolved);
    }
    resolvedCloneUrl = resolved.value.cloneUrl;
    resolvedCredentialId = resolved.value.used_credential_id;
  }

  const tag = dockerImage || `moor/${project.name}:latest`;
  const status = isImageProject ? "pulling" : "building";
  writeLog(
    `[run] image tag will be: ${tag}` +
      (resolvedCredentialId !== null
        ? ` source_credential_id=${resolvedCredentialId}`
        : !isImageProject
          ? " anonymous-clone"
          : ""),
  );

  const run = deps.createBuildRun(project.id);

  let streamClosed = false;
  let keepalive: ReturnType<typeof setInterval> | null = null;
  let markComplete: () => void = () => {};
  const completion = new Promise<void>((resolve) => {
    markComplete = resolve;
  });
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const encoder = new TextEncoder();

      const send = (event: string, data: unknown) => {
        if (streamClosed) return;
        try {
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        } catch {
          streamClosed = true;
        }
      };

      const safeClose = () => {
        if (keepalive !== null) clearInterval(keepalive);
        if (streamClosed) return;
        streamClosed = true;
        try {
          controller.close();
        } catch {}
      };

      keepalive = setInterval(() => {
        if (streamClosed) return;
        try {
          controller.enqueue(encoder.encode(":keepalive\n\n"));
        } catch {
          streamClosed = true;
        }
      }, 5000);

      const runLifecycle = async () => {
        if (run.abort.signal.aborted) {
          send("error", "cancelled by user");
          return;
        }
        const drained = deps.requireNotDraining();
        if (drained) throw new Error(await responseErrorMessage(drained));

        const currentProject = refreshProjectLifecycleState(project, deps);
        if (!currentProject) throw new Error("Not found");

        deps.setProjectRecordedStatus(project.id, status, currentProject.container_id);

        send("run", { run_id: run.id, project_id: project.id, status: "running" });

        const log = (line: string) => {
          send("log", line);
          run.appendStdout(line);
        };

        const startTime = deps.now();

        try {
          if (dockerImage) {
            log(`Pulling ${dockerImage}...\n`);
            await deps.pullImageStreaming(dockerImage, log, run.abort.signal);
          } else {
            if (!resolvedCloneUrl) throw new Error("Unable to resolve clone URL");
            await deps.buildImageStreaming(
              resolvedCloneUrl,
              project.branch,
              project.dockerfile,
              tag,
              log,
              noCache,
              run.abort.signal,
            );
          }

          const elapsed = ((deps.now() - startTime) / 1000).toFixed(1);
          const verb = isImageProject ? "Pull" : "Build";

          run.markStreamingDone();

          deps.updateProjectImageTag(project.id, tag);
          deps.setProjectRecordedStatus(project.id, "stopped", currentProject.container_id);

          log(`\n${verb} completed in ${elapsed}s\n`);

          const detectedPorts = await deps.autoDetectPorts(project.id, tag, true);
          for (const { host_port, container_port } of detectedPorts) {
            log(`Port ${container_port} → host :${host_port}\n`);
          }
        } catch (e) {
          if (run.abort.signal.aborted) {
            await deps.reconcileProjectStatusAfterInterrupt(
              project.id,
              currentProject.container_id,
            );
            send("error", "cancelled by user");
            safeClose();
            return;
          }
          const rawMessage = e instanceof Error ? e.message : "Unknown error";

          const message = redactCredentialsInText(rawMessage);
          writeError(`[run] FAILED: ${message}`);
          run.appendStderr(`${message}\n`);
          run.finalize(1);
          deps.setProjectRecordedStatus(project.id, "error", currentProject.container_id);
          for (const ev of buildErrorEvents(message)) send(ev.event, ev.data);
          safeClose();
          return;
        }

        try {
          log("Starting container...\n");
          const containerId = await createStartAndRecord(currentProject, tag, deps);
          writeLog(`[run] container started: ${containerId}`);

          if (currentProject.domain) {
            log(`Route: ${currentProject.domain} -> :${currentProject.domain_port}\n`);
          }

          log("Checking that the app stays up...\n");
          const startup = await deps.waitForStartup(project.id, containerId);
          if (!startup.ok) {
            writeError(`[run] STARTUP CHECK FAILED: ${startup.message}`);
            run.appendStderr(`${startup.message}\n`);
            run.finalize(1);
            send("error", startup.message);
            return;
          }

          run.finalize(0);
          send("done", "Container started");
        } catch (e) {
          deps.setProjectRecordedStatus(project.id, "error", currentProject.container_id);
          const message = e instanceof Error ? e.message : "Unknown error";
          writeError(`[run] CONTAINER START FAILED: ${message}`);
          run.appendStderr(`${message}\n`);
          run.finalize(1);
          send("error", message);
        }
      };

      try {
        if (input.lifecycleLockHeld) await runLifecycle();
        else await withProjectLifecycleLocks(project, runLifecycle);
      } catch (error) {
        const message = redactCredentialsInText(
          error instanceof Error ? error.message : "Deployment failed",
        );
        run.appendStderr(`${message}\n`);
        run.finalize(1);
        send("error", message);
      } finally {
        safeClose();
        markComplete();
      }
    },
    cancel() {
      if (keepalive !== null) clearInterval(keepalive);
      streamClosed = true;
    },
  });

  return { kind: "stream", stream, completion, runId: run.id };
}

export async function buildProject(
  project: Project,
  partialDeps?: Partial<DeployDeps>,
): Promise<ProjectActionResult> {
  const deps = makeDeployDeps(partialDeps);

  const drained = deps.requireNotDraining();
  if (drained) return { kind: "response", response: drained };
  const conflict = activeBuildConflict(project);
  if (conflict) return conflict;

  writeLog(
    `[build] project=${project.name} github_url=${redactCredentials(project.github_url) ?? ""}`,
  );
  if (!project.github_url) {
    writeLog("[build] rejected — no github_url");
    return errorResult("No GitHub URL configured", 400);
  }
  const urlError = validateGithubUrl(project.github_url);
  if (urlError) return errorResult(urlError, 400);

  const resolved = deps.resolveCredentialForBuild(
    project.github_url,
    project.source_credential_id ?? undefined,
  );
  if (!resolved.ok) {
    return resolverFailureResult(resolved);
  }
  const { cloneUrl, used_credential_id } = resolved.value;

  const tag = `moor/${project.name}:latest`;
  writeLog(
    `[build] tag=${tag} branch=${project.branch} dockerfile=${project.dockerfile} ` +
      (used_credential_id !== null
        ? `source_credential_id=${used_credential_id}`
        : "anonymous-clone"),
  );
  deps.setProjectRecordedStatus(project.id, "building", project.container_id);

  const run = deps.createBuildRun(project.id);

  try {
    writeLog("[build] starting docker build...");
    await deps.buildImageStreaming(
      cloneUrl,
      project.branch,
      project.dockerfile,
      tag,
      (line) => run.appendStdout(line),
      false,
      run.abort.signal,
    );
    run.markStreamingDone();
    deps.updateProjectImageTag(project.id, tag);
    deps.setProjectRecordedStatus(project.id, "stopped", project.container_id);

    await deps.autoDetectPorts(project.id, tag, true);

    run.finalize(0);
    writeLog("[build] done — status set to 'stopped'");
    return { kind: "json", body: { message: "Build complete" } };
  } catch (e) {
    if (run.abort.signal.aborted) {
      await deps.reconcileProjectStatusAfterInterrupt(project.id, project.container_id);
      return errorResult("cancelled by user", 499);
    }
    deps.setProjectRecordedStatus(project.id, "error", project.container_id);
    const rawMessage = e instanceof Error ? e.message : "Unknown error";
    const message = redactCredentialsInText(rawMessage);
    writeError(`[build] FAILED: ${message}`);
    run.appendStderr(`${message}\n`);
    run.finalize(1);
    return buildErrorResult(message);
  }
}

export async function startProject(
  project: Project,
  partialDeps?: Partial<DeployDeps>,
  input: StartProjectInput = {},
): Promise<ProjectActionResult> {
  const deps = makeDeployDeps(partialDeps);

  return withProjectLifecycleLocks(project, async () => {
    const drained = deps.requireNotDraining();
    if (drained) return { kind: "response", response: drained };

    const currentProject = refreshProjectLifecycleState(project, deps);
    if (!currentProject) return errorResult("Not found", 404);
    if (!input.replaceRunning) {
      const handled = await handleExistingContainer(currentProject, deps);
      if (handled) return handled;
    }
    return startProjectAfterDrainCheck(currentProject, deps);
  });
}

async function handleExistingContainer(
  project: Project,
  deps: DeployDeps,
): Promise<ProjectActionResult | null> {
  const containerId = project.container_id;
  if (!containerId) return null;

  const inspected = await deps.inspectContainer(containerId);
  if (!inspected.ok) {
    if (inspected.kind === "missing") return null;
    return {
      kind: "json",
      body: { error: "Docker unreachable", reason: "docker_error", message: inspected.message },
      status: 503,
    };
  }

  const { state } = inspected;
  if (!state.Running) return null;
  if (state.Paused || parseContainerState(state).live_status !== "running") {
    writeLog(`[start] container ${containerId} is paused or restarting, replacing it`);
    return restartProject(project, deps, { lifecycleLockHeld: true });
  }

  writeLog(`[start] container ${containerId} is already running`);
  deps.setProjectRecordedStatus(project.id, "running", containerId);
  await deps.refreshLiveState(project.id, containerId);
  return {
    kind: "json",
    body: { message: "Container is already running", already_running: true },
  };
}

async function startProjectAfterDrainCheck(
  project: Project,
  deps: DeployDeps,
): Promise<ProjectActionResult> {
  writeLog(`[start] project=${project.name} image=${project.image_tag}`);
  if (!project.image_tag) {
    writeLog("[start] rejected — no image built");
    return errorResult("No image built yet", 400);
  }

  const envs = deps.listEnvVars(project.id);
  const ports = deps.getProjectPorts(project.id);
  writeLog(
    `[start] creating container moor-${project.name} with ${envs.length} env vars and ${ports.length} ports`,
  );

  try {
    const config = buildContainerStartConfig(project, deps, envs, ports);
    const containerId = await deps.createAndStartContainer(
      project.image_tag,
      `moor-${project.name}`,
      config.envs,
      config.ports,
      project.restart_policy,
      { memoryLimitMb: project.memory_limit_mb, cpus: project.cpus },
      config.volumes,
      config.labels,
      config.extras,
    );
    writeLog(`[start] container started: ${containerId}`);
    deps.updateProjectContainerId(project.id, containerId);
    deps.setProjectRecordedStatus(project.id, "running", containerId);

    if (project.domain) {
      await deps.syncCaddyRoutes();
    }

    return { kind: "json", body: { message: "Container started" } };
  } catch (e) {
    deps.setProjectRecordedStatus(project.id, "error", project.container_id);
    const message = e instanceof Error ? e.message : "Unknown error";
    writeError(`[start] FAILED: ${message}`);
    return errorResult(message, 500);
  }
}

export async function restartProject(
  project: Project,
  partialDeps?: Partial<DeployDeps>,
  input: RestartProjectInput = {},
): Promise<ProjectActionResult> {
  const deps = makeDeployDeps(partialDeps);

  const restartLifecycle = async (): Promise<ProjectActionResult> => {
    const currentProject = refreshProjectLifecycleState(project, deps);
    if (!currentProject) return errorResult("Not found", 404);

    const drained = deps.requireNotDraining();
    if (drained) return { kind: "response", response: drained };

    if (!currentProject.image_tag) return errorResult("No image built yet", 400);

    const stopped = await stopProjectAfterLifecycleLock(currentProject, deps);
    if (stopped.kind !== "json" || (stopped.status !== undefined && stopped.status >= 400)) {
      return stopped;
    }
    const started = await startProjectAfterDrainCheck(currentProject, deps);
    if (started.kind !== "json" || (started.status !== undefined && started.status >= 400)) {
      return started;
    }

    return { kind: "json", body: { message: "Container restarted" } };
  };

  return input.lifecycleLockHeld
    ? restartLifecycle()
    : withProjectLifecycleLocks(project, restartLifecycle);
}

export async function stopProject(
  project: Project,
  partialDeps?: Partial<DeployDeps>,
): Promise<ProjectActionResult> {
  const deps = makeDeployDeps(partialDeps);

  return withProjectLifecycleLocks(project, () => stopProjectAfterLifecycleLock(project, deps));
}

async function stopProjectAfterLifecycleLock(
  project: Project,
  deps: DeployDeps,
): Promise<ProjectActionResult> {
  const currentProject = refreshProjectLifecycleState(project, deps);
  if (!currentProject) return errorResult("Not found", 404);
  const containerId = currentProject.container_id;

  writeLog(`[stop] project=${project.name} container=${containerId}`);
  if (!containerId) {
    writeLog("[stop] no container — marking as stopped");
    deps.setProjectRecordedStatus(project.id, "stopped", containerId);
    return { kind: "json", body: { message: "Container stopped" } };
  }

  let wasRunning: boolean;
  try {
    ({ wasRunning } = await deps.stopContainer(containerId));
    writeLog("[stop] container stopped");
  } catch (e) {
    const message = e instanceof Error ? e.message : "Unknown error";
    writeError(`[stop] FAILED: ${message}`);
    return errorResult(message, 500);
  }

  deps.setProjectRecordedStatus(project.id, "stopped", containerId);
  await deps.recordLiveStop(project.id, containerId, wasRunning);
  return { kind: "json", body: { message: "Container stopped" } };
}
