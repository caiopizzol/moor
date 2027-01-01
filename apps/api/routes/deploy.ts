import type {
  CreateProjectRequest,
  DeployRequest,
  DeploySummary,
  UpdateProjectRequest,
} from "../../../packages/contract/src/index";
import { validateGithubRepoUrl } from "../../../packages/contract/src/index";
import { activeBuildRuns } from "../build-runs";
import { checkDeploy } from "../deploy-preflight";
import {
  validateFileContent,
  validateFileMode,
  validateFilePath,
  validateStringArray,
} from "../container-config";
import db from "../db";
import {
  acquireProjectLifecycleLock,
  acquireProjectNameLifecycleLock,
  type DeployProjectInput,
  deployProject,
  drainProjectAction,
  type Project,
  type ProjectActionResult,
} from "../deploy";
import { previewSettings } from "../deploy-settings";
import { requireNotDraining } from "../drain";
import { performCheck } from "../source-check";
import { errorResponse, readJsonObject, responseErrorMessage } from "../http";
import { validateCpus, validateMemoryLimitMb } from "../resource-limits";
import {
  buildDockerName,
  validateDockerName,
  validateVolumeName,
  validateVolumeTarget,
} from "../volumes";
import { listProjectEnvs, replaceProjectEnvs } from "./envs";
import { setProjectFile } from "./files";
import { createProject, saveProjectUpdate, updateProject } from "./projects";
import { addProjectVolume } from "./volumes";

type DeployRouteDeps = {
  requireNotDraining: () => Response | null;
  runProject: (project: Project, input: DeployProjectInput) => Promise<ProjectActionResult>;
  checkSource: Parameters<typeof checkDeploy>[1];
};

const defaultDeps: DeployRouteDeps = {
  requireNotDraining,
  runProject: deployProject,
  checkSource: (request) => performCheck(request),
};

export async function handleDeploy(
  req: Request,
  url: URL,
  partialDeps: Partial<DeployRouteDeps> = {},
): Promise<Response | null> {
  const deps = { ...defaultDeps, ...partialDeps };
  if (req.method !== "POST" || url.pathname !== "/api/deploy") return null;

  const parsed = await readJsonObject(req);
  if (!parsed.ok) return parsed.response;
  const input = { ...parsed.value };
  if (typeof input.branch === "string") input.branch = input.branch.trim();
  for (const key of ["github_url", "docker_image", "branch"] as const) {
    if (typeof input[key] === "string" && !input[key].trim()) delete input[key];
  }
  if (!isDeployRequest(input)) {
    return errorResponse(validateDeployInput(input) ?? "Invalid deploy request", 400);
  }
  const shouldRun = input.run !== false;
  const shouldWait = input.wait !== false;

  if (shouldRun) {
    const drained = deps.requireNotDraining();
    if (drained) return drained;
  }

  const check = await checkDeploy(input, deps.checkSource);
  if (!check.ok) {
    const { blocker } = check;
    if (blocker.code === "project_exists") return errorResponse(blocker.message, 409);
    if (blocker.code === "deployment_in_progress") {
      return Response.json(
        {
          ok: false,
          ...blocker,
          project_name: input.name,
          status: "building",
        },
        { status: 409 },
      );
    }
    if (blocker.code === "domain_in_use") {
      return errorResponse(`${blocker.message} Refusing before Caddy reload.`, 409);
    }
    if (blocker.code === "source_required") {
      return errorResponse(blocker.message, 400);
    }
    return Response.json(
      {
        ok: false,
        ...blocker,
        error: `[run] ${JSON.stringify(blocker)}`,
      },
      { status: 400 },
    );
  }

  const releaseNameLock = await acquireProjectNameLifecycleLock(input.name);
  let releaseIdLock: (() => void) | undefined;
  let streamOwnsLocks = false;
  const releaseLocks = () => {
    releaseIdLock?.();
    releaseNameLock();
  };

  try {
    let existing = db
      .query<Project, import("bun:sqlite").SQLQueryBindings[]>(
        "SELECT * FROM projects WHERE name = ?",
      )
      .get(input.name);
    if (existing && !input.update_existing) {
      return errorResponse(
        `Project "${input.name}" already exists. Pass update_existing: true (moor project deploy ${input.name} --update-existing) to update it.`,
        409,
      );
    }
    if (
      existing &&
      shouldRun &&
      Array.from(activeBuildRuns.values()).some((run) => run.projectId === existing?.id)
    ) {
      return Response.json(
        {
          ok: false,
          code: "deployment_in_progress",
          project_id: existing.id,
          project_name: existing.name,
          status: "building",
          message:
            "A deployment is already running for this project. Inspect its latest run before retrying.",
        },
        { status: 409 },
      );
    }
    if (!existing) {
      const sources = (input.github_url ? 1 : 0) + (input.docker_image ? 1 : 0);
      if (sources !== 1) {
        return errorResponse("Provide exactly one of github_url or docker_image", 400);
      }
    }

    if (existing) {
      releaseIdLock = await acquireProjectLifecycleLock(existing.id);
      existing = db
        .query<Project, [number, string]>("SELECT * FROM projects WHERE id = ? AND name = ?")
        .get(existing.id, input.name);
      if (!existing) return errorResponse("Project was renamed or removed before deployment", 409);
    }
    if (shouldRun) {
      const drained = deps.requireNotDraining();
      if (drained) return drained;
    }

    const normalizedDomain =
      input.domain === undefined ? undefined : input.domain?.trim().toLowerCase() || null;
    if (normalizedDomain) {
      const conflict = db
        .query<{ id: number; name: string }, import("bun:sqlite").SQLQueryBindings[]>(
          "SELECT id, name FROM projects WHERE lower(trim(domain)) = ? AND id != ? LIMIT 1",
        )
        .get(normalizedDomain, existing?.id ?? -1);
      if (conflict) {
        return errorResponse(
          `Domain "${normalizedDomain}" is already used by project "${conflict.name}" (id=${conflict.id}). Refusing before Caddy reload.`,
          409,
        );
      }
    }

    const newVolumes = new Map<string, VolumeInput>();
    for (const volume of input.volumes ?? []) {
      const check = checkVolume(input.name, existing?.id, volume);
      if (check === "exists") continue;
      if (check !== "new") return check;
      newVolumes.set(volume.name, volume);
    }

    const stage = shouldRun && !!existing?.container_id;
    const updateBody: UpdateProjectRequest = projectMetadata(input);
    if (normalizedDomain !== undefined) updateBody.domain = normalizedDomain;
    let projectId: number;
    let projectName: string;
    let action: DeploySummary["action"];
    if (existing) {
      if (!stage && Object.keys(updateBody).length > 0) {
        const response = await updateProject(existing.id, updateBody);
        if (!response.ok) return await stepError("update", response);
      }
      projectId = existing.id;
      projectName = existing.name;
      action = "updated";
    } else {
      const createBody: CreateProjectRequest = { name: input.name, ...projectMetadata(input) };
      if (check.branch) createBody.branch = check.branch;
      if (normalizedDomain !== undefined) createBody.domain = normalizedDomain;
      const response = await createProject(createBody);
      if (!response.ok) return await stepError("create", response);
      const created = await response.json();
      if (
        !isObject(created) ||
        typeof created.id !== "number" ||
        typeof created.name !== "string"
      ) {
        return errorResponse("[create] project response is missing id or name", 500);
      }
      projectId = created.id;
      projectName = created.name;
      action = "created";
      releaseIdLock = await acquireProjectLifecycleLock(projectId);
    }

    const envEntries = Object.entries(input.env ?? {}).map(([key, value]): [string, string] => [
      key.trim(),
      value,
    ]);
    const readSettings = () =>
      db
        .query<Record<string, unknown> & { domain_port: number | null }, [number]>(
          "SELECT * FROM projects WHERE id = ?",
        )
        .get(projectId);
    const settingsBefore = readSettings();
    const configure = () => {
      if (stage) {
        const settings = readSettings();
        const edited = (key: string) => settings?.[key] !== settingsBefore?.[key];
        const source = ["github_url", "docker_image", "source_credential_id"];
        const sourceEdited = source.some(edited);
        const deployedRepo = updateBody.github_url ?? settingsBefore?.github_url;
        if (sourceEdited && settings?.github_url !== deployedRepo) {
          source.push("branch", "dockerfile");
        }
        const unedited = { ...updateBody };
        for (const key of Object.keys(unedited)) {
          if (edited(key) || (sourceEdited && source.includes(key))) {
            Reflect.deleteProperty(unedited, key);
          }
        }
        if (settings && edited("domain_port")) unedited.domain_port = settings.domain_port;
        if (Object.keys(unedited).length > 0) {
          const response = saveProjectUpdate(projectId, unedited);
          if (!response.ok) return { step: "update", response };
        }
      }
      for (const volume of newVolumes.values()) {
        const response = addProjectVolume({ id: projectId, name: projectName }, volume);
        if (!response.ok) {
          return { step: "volumes", response };
        }
      }

      for (const file of input.files ?? []) {
        const response = setProjectFile(projectId, file);
        if (!response.ok) {
          return { step: "files", response };
        }
      }

      if (envEntries.length > 0) {
        const merged = new Map(listProjectEnvs(projectId).map(({ key, value }) => [key, value]));
        for (const [key, value] of envEntries) merged.set(key, value);
        replaceProjectEnvs(
          projectId,
          Array.from(merged, ([key, value]) => ({ key, value })),
        );
      }

      return null;
    };

    const prepare = () => {
      const failure = configure();
      if (failure) return failure;
      return {
        project: db.query<Project, [number]>("SELECT * FROM projects WHERE id = ?").get(projectId),
      };
    };
    const prepared = stage ? previewSettings(prepare) : prepare();
    if ("response" in prepared) return await stepError(prepared.step, prepared.response);
    const { project } = prepared;
    const summary: DeploySummary = {
      action,
      project_id: projectId,
      project_name: projectName,
      env_keys: envEntries.map(([key]) => key),
      run: shouldRun,
      env_changes_pending_restart:
        !shouldRun && envEntries.length > 0 && existing?.status === "running",
    };

    if (!shouldRun) return deployStreamResponse(summary);

    if (!project) return errorResponse("[run] Project not found after configuration", 500);
    const result = await deps.runProject(project, {
      noCache: false,
      lifecycleLockHeld: true,
      ...(stage
        ? {
            previousDomain: existing?.domain,
            applySettings: () => {
              if (
                normalizedDomain &&
                db
                  .query("SELECT 1 FROM projects WHERE lower(trim(domain)) = ? AND id != ?")
                  .get(normalizedDomain, projectId)
              ) {
                throw new Error("Domain is already in use by another project");
              }
              const failure = configure();
              if (failure) throw new Error("Failed to apply deployment settings: " + failure.step);
            },
          }
        : {}),
    });
    if (result.kind === "response") return await stepError("run", result.response);
    if (result.kind === "json" && result.status !== undefined && result.status >= 400) {
      const error = `[run] ${JSON.stringify(result.body) ?? String(result.body)}`;
      return isObject(result.body)
        ? Response.json({ ...result.body, error }, { status: result.status })
        : errorResponse(error, result.status);
    }
    if (result.kind === "json") {
      return deployStreamResponse(summary, eventStream("done", result.body));
    }
    if (!shouldWait && result.runId !== undefined) {
      streamOwnsLocks = true;
      drainProjectAction(result, releaseLocks);
      return Response.json(
        {
          ...summary,
          run_id: result.runId,
          status: "running",
        },
        { status: 202 },
      );
    }
    const response = deployStreamResponse(summary, result.stream, result.completion, releaseLocks);
    streamOwnsLocks = true;
    return response;
  } finally {
    if (!streamOwnsLocks) releaseLocks();
  }
}

function validateDeployInput(input: Record<string, unknown>): string | null {
  if (typeof input.name !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(input.name)) {
    return "name must start alphanumeric; allowed chars: a-z A-Z 0-9 _ -";
  }
  if (input.github_url !== undefined && typeof input.github_url !== "string") {
    return "github_url must be a string";
  }
  if (input.docker_image !== undefined && typeof input.docker_image !== "string") {
    return "docker_image must be a string";
  }
  if (input.github_url && input.docker_image) {
    return "Cannot set both github_url and docker_image";
  }
  if (typeof input.github_url === "string" && input.github_url) {
    try {
      validateGithubRepoUrl(input.github_url);
    } catch (error) {
      return error instanceof Error ? error.message : "Invalid github_url";
    }
  }
  for (const key of ["branch", "dockerfile"] as const) {
    if (input[key] !== undefined && typeof input[key] !== "string") {
      return `${key} must be a string`;
    }
  }
  if (input.domain !== undefined && input.domain !== null && typeof input.domain !== "string") {
    return "domain must be a string or null";
  }
  if (
    input.domain_port !== undefined &&
    input.domain_port !== null &&
    (typeof input.domain_port !== "number" ||
      !Number.isInteger(input.domain_port) ||
      input.domain_port <= 0)
  ) {
    return "domain_port must be a positive integer or null";
  }
  if (
    input.restart_policy !== undefined &&
    (typeof input.restart_policy !== "string" ||
      !["no", "on-failure", "always", "unless-stopped"].includes(input.restart_policy))
  ) {
    return "restart_policy must be one of: no, on-failure, always, unless-stopped";
  }
  const memoryError = validateMemoryLimitMb(input.memory_limit_mb);
  if (memoryError) return memoryError;
  const cpuError = validateCpus(input.cpus);
  if (cpuError) return cpuError;
  const commandError = validateStringArray(input.command, "command");
  if (commandError) return commandError;
  const entrypointError = validateStringArray(input.entrypoint, "entrypoint");
  if (entrypointError) return entrypointError;
  if (input.run !== undefined && typeof input.run !== "boolean") return "run must be a boolean";
  if (input.wait !== undefined && typeof input.wait !== "boolean") return "wait must be a boolean";
  if (
    input.source_credential_id !== undefined &&
    input.source_credential_id !== null &&
    (typeof input.source_credential_id !== "number" ||
      !Number.isSafeInteger(input.source_credential_id) ||
      input.source_credential_id <= 0)
  ) {
    return "source_credential_id must be a positive integer or null";
  }
  if (input.update_existing !== undefined && typeof input.update_existing !== "boolean") {
    return "update_existing must be a boolean";
  }
  if (input.env !== undefined) {
    if (!isObject(input.env)) return "env must be an object of string values";
    const seen = new Set<string>();
    for (const [key, value] of Object.entries(input.env)) {
      if (typeof value !== "string") return "env must be an object of string values";
      const trimmed = key.trim();
      if (trimmed === "") return "env keys must be non-empty";
      if (seen.has(trimmed)) return `env must not contain duplicate key "${trimmed}"`;
      seen.add(trimmed);
    }
  }
  if (input.volumes !== undefined && !Array.isArray(input.volumes)) {
    return "volumes must be an array";
  }
  if (Array.isArray(input.volumes)) {
    const targetsByName = new Map<string, string>();
    const namesByTarget = new Map<string, string>();
    for (const volume of input.volumes) {
      if (!isObject(volume)) return "each volume must be an object";
      const nameError = validateVolumeName(volume.name);
      if (nameError) return nameError;
      const targetError = validateVolumeTarget(volume.target);
      if (targetError) return targetError;
      if (typeof volume.name !== "string" || typeof volume.target !== "string") {
        return "each volume name and target must be strings";
      }
      const name = volume.name;
      const target = volume.target;
      const previousTarget = targetsByName.get(name);
      if (previousTarget !== undefined && previousTarget !== target) {
        return `volume "${name}" has conflicting targets "${previousTarget}" and "${target}"`;
      }
      const previousName = namesByTarget.get(target);
      if (previousName !== undefined && previousName !== name) {
        return `volume target "${target}" is used by both "${previousName}" and "${name}"`;
      }
      targetsByName.set(name, target);
      namesByTarget.set(target, name);
    }
  }
  if (input.files !== undefined && !Array.isArray(input.files)) {
    return "files must be an array";
  }
  if (Array.isArray(input.files)) {
    for (const file of input.files) {
      if (!isObject(file)) return "each file must be an object";
      const pathError = validateFilePath(file.path);
      if (pathError) return pathError;
      const contentError = validateFileContent(file.content, file.env_ref);
      if (contentError) return contentError;
      const modeError = validateFileMode(file.mode);
      if (modeError) return modeError;
    }
  }
  return null;
}

function isDeployRequest(input: Record<string, unknown>): input is DeployRequest {
  return validateDeployInput(input) === null;
}

type VolumeInput = NonNullable<DeployRequest["volumes"]>[number];

function checkVolume(
  projectName: string,
  projectId: number | undefined,
  volume: VolumeInput,
): "new" | "exists" | Response {
  const dockerName = buildDockerName(projectName, volume.name);
  const nameError = validateDockerName(dockerName);
  if (nameError) return errorResponse(`[volumes] failed to add ${volume.name}: ${nameError}`, 400);
  const conflict = (message: string) =>
    errorResponse(`[volumes] conflict adding ${volume.name}: ${message}`, 409);

  const saved = db
    .query<
      { project_id: number; name: string; target: string; docker_name: string },
      import("bun:sqlite").SQLQueryBindings[]
    >(
      "SELECT project_id, name, target, docker_name FROM project_volumes WHERE project_id = ? OR docker_name = ?",
    )
    .all(projectId ?? -1, dockerName);
  const own = saved.filter((row) => row.project_id === projectId);
  const sameName = own.find((row) => row.name === volume.name);
  if (sameName?.target === volume.target) return "exists";
  if (sameName) {
    return conflict(
      `existing target "${sameName.target}" differs from requested "${volume.target}". Keep the existing target or omit this volume from moor project deploy. To move the mount and keep its data, run moor volume remove ${projectName} ${volume.name}, then deploy again with --volume ${volume.name}:${volume.target}.`,
    );
  }
  const sameTarget = own.find((row) => row.target === volume.target);
  if (sameTarget) {
    return conflict(`volume "${sameTarget.name}" is already mounted at "${volume.target}".`);
  }
  if (saved.some((row) => row.docker_name === dockerName)) {
    return conflict(
      `a Docker volume named "${dockerName}" already exists for another project. Use a different volume name.`,
    );
  }
  return "new";
}

function projectMetadata(input: DeployRequest): UpdateProjectRequest {
  const output: UpdateProjectRequest = {};
  if (input.github_url !== undefined) output.github_url = input.github_url;
  if (input.docker_image !== undefined) output.docker_image = input.docker_image;
  if (input.branch !== undefined) output.branch = input.branch;
  if (input.dockerfile !== undefined) output.dockerfile = input.dockerfile;
  if (input.domain !== undefined) output.domain = input.domain;
  if (input.domain_port !== undefined) output.domain_port = input.domain_port;
  if (input.restart_policy !== undefined) output.restart_policy = input.restart_policy;
  if (input.memory_limit_mb !== undefined) output.memory_limit_mb = input.memory_limit_mb;
  if (input.cpus !== undefined) output.cpus = input.cpus;
  if (input.source_credential_id !== undefined) {
    output.source_credential_id = input.source_credential_id;
  }
  if (input.command !== undefined) output.command = input.command;
  if (input.entrypoint !== undefined) output.entrypoint = input.entrypoint;
  return output;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function stepError(step: string, response: Response): Promise<Response> {
  return errorResponse(`[${step}] ${await responseErrorMessage(response)}`, response.status);
}

function deployStreamResponse(
  summary: DeploySummary,
  inner?: ReadableStream<Uint8Array>,
  completion?: Promise<void>,
  finalize: () => void = () => {},
): Response {
  const encoder = new TextEncoder();
  let innerReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let cancelled = false;
  let finalized = false;
  const finalizeOnce = () => {
    if (finalized) return;
    finalized = true;
    finalize();
  };
  const finish = async () => {
    try {
      await completion;
    } finally {
      finalizeOnce();
    }
  };
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        controller.enqueue(encoder.encode(`event: deploy\ndata: ${JSON.stringify(summary)}\n\n`));
        if (inner) {
          innerReader = inner.getReader();
          while (!cancelled) {
            const { done, value } = await innerReader.read();
            if (done) break;
            if (!cancelled) controller.enqueue(value);
          }
        } else {
          controller.enqueue(encoder.encode('event: done\ndata: "Configuration saved"\n\n'));
        }
        if (!cancelled) controller.close();
      } finally {
        innerReader?.releaseLock();
        innerReader = undefined;
        await finish();
      }
    },
    async cancel(reason) {
      cancelled = true;
      try {
        await innerReader?.cancel(reason);
      } finally {
        await finish();
      }
    },
  });
  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    },
  });
}

function eventStream(event: string, data: unknown): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(
        new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
      );
      controller.close();
    },
  });
}
