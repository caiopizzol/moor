import { writeLog, writeWarn } from "../log";
import type {
  CreateProjectRequest,
  UpdateProjectRequest,
} from "../../../packages/contract/src/index";
import { CaddyRejectedRoutesError, changeCaddyRoutes, syncCaddyRoutes } from "../caddy";
import type { ApplyRoutes } from "../caddy";
import { parseStringArray, serializeStringArray, validateStringArray } from "../container-config";
import db from "../db";
import { withProjectLifecycleLock, withProjectLifecycleLocks } from "../deploy";
import { removeContainer, removeVolume, stopContainer } from "../docker";
import { errorResponse, readJsonObject, responseErrorMessage } from "../http";
import { getProjectPorts } from "../ports";
import { reconcileGithubUrl, redactCredentials, serializeProject } from "../redact";
import { validateCpus, validateMemoryLimitMb } from "../resource-limits";
import { collectProjectVolumeDockerNames } from "./volumes";

type ProjectRow = {
  github_url?: string | null;
  domain?: string | null;
} & Record<string, unknown>;

function presentProject(row: ProjectRow) {
  const redacted = serializeProject(row);
  return {
    ...redacted,
    command: parseStringArray(typeof redacted.command === "string" ? redacted.command : null),
    entrypoint: parseStringArray(
      typeof redacted.entrypoint === "string" ? redacted.entrypoint : null,
    ),
    ports: getProjectPorts(Number(row.id)),
  };
}

function validateSourceCredentialId(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    return "source_credential_id must be a positive integer or null";
  }
  const exists = db.query("SELECT 1 FROM source_credentials WHERE id = ?").get(value);
  if (!exists) {
    return `source_credential_id ${value} does not reference an existing credential`;
  }
  return null;
}

const HOSTNAME =
  /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;

function normalizeDomain(domain: string | null | undefined): string | null {
  return domain?.trim().toLowerCase() || null;
}

function checkDomain(domain: string, projectId: number | null): Response | null {
  if (!HOSTNAME.test(domain)) {
    return errorResponse(
      "domain must be a hostname such as app.example.com, without a scheme, port or path. Write international names in their xn-- form.",
      400,
    );
  }
  const owner = db
    .query<{ name: string }, import("bun:sqlite").SQLQueryBindings[]>(
      "SELECT name FROM projects WHERE lower(trim(domain)) = ? AND id IS NOT ? LIMIT 1",
    )
    .get(domain, projectId);
  return owner
    ? errorResponse(`Domain "${domain}" is already used by project "${owner.name}".`, 409)
    : null;
}

async function applyCaddySync(
  action: string,
  applyRoutes: () => Promise<void>,
  onRejected?: { undo: () => void; outcome: string },
): Promise<Response | null> {
  try {
    await applyRoutes();
    return null;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (e instanceof CaddyRejectedRoutesError) {
      onRejected?.undo();
      const outcome = onRejected?.outcome ?? `${action} saved.`;
      return errorResponse(
        `${outcome} Caddy rejected the new routes and keeps serving the previous ones: ${msg}`,
        500,
      );
    }
    return errorResponse(
      `${action} saved, but Caddy route apply failed: ${msg}\n` +
        "Manual recovery: docker compose exec caddy caddy reload --config /app/data/Caddyfile --adapter caddyfile",
      500,
    );
  }
}

export async function handleProjects(req: Request, url: URL): Promise<Response | null> {
  const match = url.pathname.match(/^\/api\/projects(?:\/(\d+))?$/);
  if (!match) return null;

  const id = match[1] ? Number(match[1]) : null;
  writeLog(`[projects] ${req.method} /api/projects${id ? `/${id}` : ""}`);

  if (req.method === "GET" && !id) {
    const rows = db
      .query<
        {
          github_url: string | null;
        },
        import("bun:sqlite").SQLQueryBindings[]
      >("SELECT * FROM projects ORDER BY name")
      .all();
    writeLog(`[projects] listing ${rows.length} projects`);
    return Response.json(rows.map(presentProject));
  }

  if (req.method === "GET" && id) {
    const row = db
      .query<
        {
          github_url: string | null;
        },
        import("bun:sqlite").SQLQueryBindings[]
      >("SELECT * FROM projects WHERE id = ?")
      .get(id);
    if (!row) return errorResponse("Not found", 404);
    return Response.json(presentProject(row));
  }

  if (req.method === "POST" && !id) {
    const body = await readProjectRequest(req);
    if (body instanceof Response) return body;
    return await createProject(body);
  }

  if (req.method === "PUT" && id) {
    const body = await readProjectRequest(req);
    if (body instanceof Response) return body;
    const current = db
      .query<{ id: number; name: string }, import("bun:sqlite").SQLQueryBindings[]>(
        "SELECT id, name FROM projects WHERE id = ?",
      )
      .get(id);
    const renaming = current !== null && body.name !== undefined && body.name !== current.name;
    if (renaming) return withProjectLifecycleLocks(current, () => updateProject(id, body));
    const { name: _unchanged, ...edit } = body;
    return updateProject(id, Object.keys(edit).length > 0 ? edit : body);
  }

  if (req.method === "DELETE" && id) {
    const projectIdentity = db
      .query<
        {
          id: number;
          name: string;
        },
        import("bun:sqlite").SQLQueryBindings[]
      >("SELECT id, name FROM projects WHERE id = ?")
      .get(id);
    const deleteProject = async () => {
      const project = db
        .query<
          {
            name: string;
            container_id: string | null;
            domain: string | null;
          },
          import("bun:sqlite").SQLQueryBindings[]
        >("SELECT name, container_id, domain FROM projects WHERE id = ?")
        .get(id);
      const confirmName = url.searchParams.get("confirm_name");
      if (project && confirmName !== null && confirmName !== project.name) {
        return errorResponse(
          `Project not deleted: it is now named "${project.name}", not "${confirmName}".`,
          409,
        );
      }
      if (project?.container_id) {
        await stopContainer(project.container_id).catch((error: unknown) =>
          writeWarn("[projects] stop before delete failed; forcing removal", error),
        );
        try {
          await removeContainer(project.container_id);
        } catch (error) {
          return errorResponse(
            `Project not deleted: Docker did not confirm that its container was removed. The app may already be stopped. Try again. (${error instanceof Error ? error.message : String(error)})`,
            502,
          );
        }
      }

      const url2 = new URL(req.url);
      const purgeVolumes = url2.searchParams.get("purge_volumes") === "true";
      const volumeNames = purgeVolumes ? collectProjectVolumeDockerNames(id) : [];
      const hadDomain = !!project?.domain;
      db.query("DELETE FROM projects WHERE id = ?").run(id);

      return { hadDomain, purgeVolumes, volumeNames };
    };
    const deleted = projectIdentity
      ? await withProjectLifecycleLocks(projectIdentity, deleteProject)
      : await withProjectLifecycleLock(id, deleteProject);
    if (deleted instanceof Response) return deleted;
    const { hadDomain, purgeVolumes, volumeNames } = deleted;

    let caddyFailure: Response | null = null;
    if (hadDomain) {
      caddyFailure = await applyCaddySync("Project deletion", syncCaddyRoutes);
    }

    const purgeFailures: Array<{ name: string; error: string }> = [];
    if (purgeVolumes && volumeNames.length > 0) {
      for (const name of volumeNames) {
        const result = await removeVolume(name);
        if (!result.ok) purgeFailures.push({ name, error: result.error });
      }
    }

    if (caddyFailure || purgeFailures.length > 0) {
      const messages: string[] = [];
      if (caddyFailure) {
        messages.push(`Caddy reload failed (${await responseErrorMessage(caddyFailure)})`);
      }
      if (purgeFailures.length > 0) {
        messages.push(
          `${purgeFailures.length} volume(s) failed to purge — remove manually via 'docker volume rm'`,
        );
      }
      const message = `Project deleted, but: ${messages.join("; ")}`;
      return Response.json(
        {
          ok: false,
          project_deleted: true,
          caddy_failed: caddyFailure !== null,
          volumes_purged: purgeVolumes ? volumeNames.length - purgeFailures.length : 0,
          volumes_failed: purgeFailures,
          message,
          error: message,
        },
        { status: 500 },
      );
    }
    if (purgeVolumes) {
      return Response.json({
        ok: true,
        project_deleted: true,
        volumes_purged: volumeNames.length,
      });
    }
    return new Response(null, { status: 204 });
  }

  return null;
}

async function readProjectRequest(req: Request): Promise<UpdateProjectRequest | Response> {
  const parsed = await readJsonObject(req);
  if (!parsed.ok) return parsed.response;
  const body = parseProjectRequest(parsed.value);
  return typeof body === "string" ? errorResponse(body, 400) : body;
}

function parseProjectRequest(input: Record<string, unknown>): UpdateProjectRequest | string {
  const output: UpdateProjectRequest = {};
  if (input.name !== undefined) {
    if (typeof input.name !== "string") return "name must be a string";
    output.name = input.name;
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
  for (const key of ["github_url", "docker_image", "domain"] as const) {
    const value = input[key];
    if (value === undefined) continue;
    if (value !== null && typeof value !== "string") return `${key} must be a string or null`;
    output[key] = value;
  }
  for (const key of ["branch", "dockerfile", "restart_policy"] as const) {
    const value = input[key];
    if (value === undefined) continue;
    if (typeof value !== "string") return `${key} must be a string`;
    output[key] = value;
  }
  const numberMessages = {
    domain_port: "domain_port must be a positive integer or null",
    memory_limit_mb: "memory_limit_mb must be an integer or null",
    cpus: "cpus must be a number or null",
    source_credential_id: "source_credential_id must be a positive integer or null",
  } as const;
  for (const key of ["domain_port", "memory_limit_mb", "cpus", "source_credential_id"] as const) {
    const value = input[key];
    if (value === undefined) continue;
    if (value !== null && typeof value !== "number") return numberMessages[key];
    output[key] = value;
  }
  for (const key of ["command", "entrypoint"] as const) {
    const value = input[key];
    if (value === undefined) continue;
    if (value === null) {
      output[key] = null;
      continue;
    }
    if (!Array.isArray(value)) return `${key} must be an array of strings`;
    const items: string[] = [];
    for (const item of value) {
      if (typeof item !== "string") return `${key} entries must all be strings`;
      items.push(item);
    }
    output[key] = items;
  }
  return output;
}

function validateProjectName(name: string): string | null {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name)) {
    return "name must be alphanumeric (hyphens and underscores allowed)";
  }
  return null;
}

export async function createProject(body: Partial<CreateProjectRequest>): Promise<Response> {
  return normalizeDomain(body.domain)
    ? await changeCaddyRoutes((applyRoutes) => insertProject(body, applyRoutes))
    : await insertProject(body, syncCaddyRoutes);
}

async function insertProject(
  body: Partial<CreateProjectRequest>,
  applyRoutes: ApplyRoutes,
): Promise<Response> {
  const {
    name,
    github_url,
    docker_image,
    branch,
    dockerfile,
    domain_port,
    restart_policy,
    memory_limit_mb,
    cpus,
    source_credential_id,
    command,
    entrypoint,
  } = body;
  const domain = normalizeDomain(body.domain);
  writeLog(
    `[projects] create: name=${name} github_url=${redactCredentials(github_url) ?? ""} docker_image=${docker_image} branch=${branch || "main"} dockerfile=${dockerfile || "Dockerfile"} domain=${domain || ""} domain_port=${domain_port || ""} memory_limit_mb=${memory_limit_mb ?? ""} cpus=${cpus ?? ""} source_credential_id=${source_credential_id ?? ""}`,
  );
  if (!name) return errorResponse("name is required", 400);
  const nameErr = validateProjectName(name);
  if (nameErr) return errorResponse(nameErr, 400);

  const memErr = validateMemoryLimitMb(memory_limit_mb);
  if (memErr) return errorResponse(memErr, 400);
  const cpuErr = validateCpus(cpus);
  if (cpuErr) return errorResponse(cpuErr, 400);
  const cmdErr = validateStringArray(command, "command");
  if (cmdErr) return errorResponse(cmdErr, 400);
  const epErr = validateStringArray(entrypoint, "entrypoint");
  if (epErr) return errorResponse(epErr, 400);

  if (!docker_image) {
    const credErr = validateSourceCredentialId(source_credential_id);
    if (credErr) return errorResponse(credErr, 400);
  }

  const existing = db.query("SELECT id FROM projects WHERE name = ?").get(name);
  if (existing) {
    return errorResponse("A project with this name already exists", 409);
  }
  const domainProblem = domain && checkDomain(domain, null);
  if (domainProblem) return domainProblem;

  const validPolicies = ["no", "on-failure", "always", "unless-stopped"];
  const policy =
    typeof restart_policy === "string" && validPolicies.includes(restart_policy)
      ? restart_policy
      : "unless-stopped";

  const effectiveSourceCredentialId = docker_image ? null : (source_credential_id ?? null);

  const result = db
    .query<ProjectRow, import("bun:sqlite").SQLQueryBindings[]>(
      "INSERT INTO projects (name, github_url, docker_image, branch, dockerfile, domain, domain_port, restart_policy, memory_limit_mb, cpus, source_credential_id, command, entrypoint) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *",
    )
    .get(
      name,
      docker_image ? null : (github_url ?? null),
      docker_image ?? null,
      branch ?? "main",
      dockerfile ?? "Dockerfile",
      domain,
      domain_port ?? null,
      policy,
      memory_limit_mb ?? null,
      cpus ?? null,
      effectiveSourceCredentialId,
      serializeStringArray(command),
      serializeStringArray(entrypoint),
    );
  if (!result) return errorResponse("Unable to create project", 500);

  if (domain) {
    const failed = await applyCaddySync("Project", () => applyRoutes(Number(result.id)), {
      undo: () => db.query("DELETE FROM projects WHERE id = ?").run(Number(result.id)),
      outcome: "The project was not created.",
    });
    if (failed) return failed;
  }

  const safe = presentProject(result);
  writeLog("[projects] created:", JSON.stringify(safe));
  return Response.json(safe, { status: 201 });
}

export async function updateProject(id: number, body: UpdateProjectRequest): Promise<Response> {
  const editsDomain = "domain" in body || "domain_port" in body;
  if (!editsDomain && !("name" in body)) return saveProjectUpdate(id, body);
  return changeCaddyRoutes(async (applyRoutes) => {
    const previous = readProjectRoute(id);
    const response = saveProjectUpdate(id, body);
    const saved = readProjectRoute(id);
    if (!response.ok || !previous || !saved) return response;
    const renamed = saved.name !== previous.name;
    if (!editsDomain && !(renamed && saved.domain)) return response;
    const undo = () =>
      db
        .query("UPDATE projects SET name = ?, domain = ?, domain_port = ? WHERE id = ?")
        .run(previous.name, previous.domain, previous.domain_port, id);
    const unchanged = renamed ? "The name, domain and port" : "The domain and its port";
    const failed = await applyCaddySync(
      "Project",
      () => applyRoutes(id),
      saved.domain ? { undo, outcome: `${unchanged} were not changed.` } : undefined,
    );
    return failed ?? response;
  });
}

function readProjectRoute(id: number) {
  return db
    .query<
      { name: string; domain: string | null; domain_port: number | null },
      import("bun:sqlite").SQLQueryBindings[]
    >("SELECT name, domain, domain_port FROM projects WHERE id = ?")
    .get(id);
}

export function saveProjectUpdate(id: number, body: UpdateProjectRequest): Response {
  const fields: string[] = [];
  const values: (string | number | null)[] = [];

  const validPolicies = ["no", "on-failure", "always", "unless-stopped"];

  if (body.name !== undefined) {
    const err = validateProjectName(body.name);
    if (err) return errorResponse(err, 400);
  }
  if ("memory_limit_mb" in body) {
    const err = validateMemoryLimitMb(body.memory_limit_mb);
    if (err) return errorResponse(err, 400);
  }
  if ("cpus" in body) {
    const err = validateCpus(body.cpus);
    if (err) return errorResponse(err, 400);
  }
  if ("command" in body) {
    const err = validateStringArray(body.command, "command");
    if (err) return errorResponse(err, 400);
  }
  if ("entrypoint" in body) {
    const err = validateStringArray(body.entrypoint, "entrypoint");
    if (err) return errorResponse(err, 400);
  }

  const switchingToDockerImage = "docker_image" in body && !!body.docker_image;
  if ("source_credential_id" in body && !switchingToDockerImage) {
    const err = validateSourceCredentialId(body.source_credential_id);
    if (err) return errorResponse(err, 400);
  }

  const previous = readProjectRoute(id);
  let domain = normalizeDomain(body.domain);
  if (domain && domain === normalizeDomain(previous?.domain)) {
    domain = previous?.domain ?? null;
  } else if (domain) {
    const domainProblem = checkDomain(domain, id);
    if (domainProblem) return domainProblem;
  }

  let skipGithubUrl = false;
  if ("github_url" in body) {
    const stored = db
      .query<
        {
          github_url: string | null;
        },
        import("bun:sqlite").SQLQueryBindings[]
      >("SELECT github_url FROM projects WHERE id = ?")
      .get(id);
    skipGithubUrl = reconcileGithubUrl(body.github_url, stored?.github_url ?? null).skip;
  }

  for (const key of [
    "name",
    "github_url",
    "docker_image",
    "branch",
    "dockerfile",
    "domain",
    "domain_port",
    "restart_policy",
    "memory_limit_mb",
    "cpus",
    "source_credential_id",
    "command",
    "entrypoint",
  ] as const) {
    if (key === "github_url" && skipGithubUrl) continue;

    if (key === "source_credential_id" && switchingToDockerImage) continue;
    if (key in body && body[key] !== undefined) {
      fields.push(`${key} = ?`);
      if (key === "domain") {
        values.push(domain);
      } else if (key === "restart_policy") {
        const policy = body[key];
        values.push(
          typeof policy === "string" && validPolicies.includes(policy) ? policy : "unless-stopped",
        );
      } else if (key === "command" || key === "entrypoint") {
        values.push(serializeStringArray(body[key]));
      } else {
        const value = body[key];
        if (value !== undefined) values.push(value);
      }
    }
  }

  if ("docker_image" in body && body.docker_image) {
    if (!fields.some((f) => f.startsWith("github_url"))) {
      fields.push("github_url = ?");
      values.push(null);
    }
    if (!fields.some((f) => f.startsWith("source_credential_id"))) {
      fields.push("source_credential_id = ?");
      values.push(null);
    }
  } else if ("github_url" in body && body.github_url && !skipGithubUrl) {
    if (!fields.some((f) => f.startsWith("docker_image"))) {
      fields.push("docker_image = ?");
      values.push(null);
    }
  }

  if ("domain" in body && !body.domain?.trim()) {
    if (!fields.some((f) => f.startsWith("domain_port"))) {
      fields.push("domain_port = ?");
      values.push(null);
    }
  }

  if (fields.length === 0) {
    if (skipGithubUrl) {
      const current = db
        .query<
          {
            github_url: string | null;
          },
          import("bun:sqlite").SQLQueryBindings[]
        >("SELECT * FROM projects WHERE id = ?")
        .get(id);
      if (!current) return errorResponse("Not found", 404);
      return Response.json(presentProject(current));
    }
    return errorResponse("No fields to update", 400);
  }

  if ("name" in body && body.name) {
    const deployed = db
      .query("SELECT 1 FROM projects WHERE id = ? AND name != ? AND container_id IS NOT NULL")
      .get(id, body.name);
    if (deployed) return errorResponse("Cannot rename a project while it has a container.", 409);

    const existing = db
      .query("SELECT id FROM projects WHERE name = ? AND id != ?")
      .get(body.name, id);
    if (existing) {
      return errorResponse("A project with this name already exists", 409);
    }
  }

  values.push(id);
  const row = db
    .query<ProjectRow, import("bun:sqlite").SQLQueryBindings[]>(
      `UPDATE projects SET ${fields.join(", ")} WHERE id = ? RETURNING *`,
    )
    .get(...values);

  if (!row) return errorResponse("Not found", 404);

  return Response.json(presentProject(row));
}
