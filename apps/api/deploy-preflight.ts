import { activeBuildRuns } from "./build-runs";
import db from "./db";
import { requireNotDraining } from "./drain";
import type { Project } from "./deploy";
import { resolveCredentialForBuild } from "./source-credential-resolver";
import { reconcileGithubUrl } from "./redact";
import { parseRepoUrl } from "./source-check";

export type DeployPreflightCheck = {
  name: string;
  ok: boolean;
  code?: string;
  message?: string;
  [key: string]: unknown;
};

export type DeployPreflightBlocker = {
  code: string;
  message: string;
  [key: string]: unknown;
};

export type DeployPreflightPlan = {
  ready: boolean;
  action: "create" | "update";
  project_name: string;
  project_id: number | null;
  checks: DeployPreflightCheck[];
  blockers: DeployPreflightBlocker[];
  next_action: string;
};

export function createDeployPreflightPlan(
  input: Record<string, unknown>,
  validateInput: (value: Record<string, unknown>) => string | null,
  options: { checkDrain?: boolean } = {},
): DeployPreflightPlan {
  const name = typeof input.name === "string" ? input.name : "";
  const checks: DeployPreflightCheck[] = [];
  const blockers: DeployPreflightBlocker[] = [];
  const validationError = validateInput(input);
  if (validationError) {
    blockers.push({ code: "invalid_request", message: validationError });
    checks.push({ name: "request", ok: false, code: "invalid_request", message: validationError });
  } else {
    checks.push({ name: "request", ok: true });
  }

  const existing = db
    .query<Project, import("bun:sqlite").SQLQueryBindings[]>(
      "SELECT * FROM projects WHERE name = ?",
    )
    .get(name);
  const updateExisting = input.update_existing === true;
  if (existing && !updateExisting) {
    blockers.push({
      code: "project_exists",
      message: `Project "${name}" already exists. Pass update_existing: true to update it.`,
      project_id: existing.id,
    });
    checks.push({ name: "project", ok: false, code: "project_exists", project_id: existing.id });
  } else {
    checks.push({
      name: "project",
      ok: true,
      action: existing ? "update" : "create",
      ...(existing ? { project_id: existing.id } : {}),
    });
  }

  const shouldRun = input.run !== false;
  if (existing && shouldRun) {
    const active = Array.from(activeBuildRuns.values()).find(
      (run) => run.projectId === existing.id,
    );
    if (active) {
      blockers.push({
        code: "deployment_in_progress",
        message:
          "A deployment is already running for this project. Inspect its latest run before retrying.",
        project_id: existing.id,
        status: "building",
      });
      checks.push({ name: "lifecycle", ok: false, code: "deployment_in_progress" });
    } else {
      checks.push({ name: "lifecycle", ok: true });
    }
  }

  if (shouldRun && options.checkDrain !== false) {
    const drained = requireNotDraining();
    if (drained) {
      blockers.push({
        code: "server_draining",
        message: "Moor is draining and is not accepting new deployments.",
        status: drained.status,
      });
      checks.push({ name: "server", ok: false, code: "server_draining" });
    } else {
      checks.push({ name: "server", ok: true });
    }
  }

  const normalizedDomain =
    input.domain === undefined
      ? (existing?.domain ?? null)
      : typeof input.domain === "string"
        ? input.domain.trim().toLowerCase() || null
        : null;
  if (normalizedDomain) {
    const conflict = db
      .query<{ id: number; name: string }, import("bun:sqlite").SQLQueryBindings[]>(
        "SELECT id, name FROM projects WHERE lower(trim(domain)) = ? AND id != ? LIMIT 1",
      )
      .get(normalizedDomain, existing?.id ?? -1);
    if (conflict) {
      blockers.push({
        code: "domain_in_use",
        message: `Domain "${normalizedDomain}" is already used by project "${conflict.name}" (id=${conflict.id}).`,
        domain: normalizedDomain,
        project_id: conflict.id,
      });
      checks.push({ name: "domain", ok: false, code: "domain_in_use" });
    } else {
      checks.push({ name: "domain", ok: true, domain: normalizedDomain });
    }
  }

  const githubUrl = typeof input.github_url === "string" ? input.github_url : "";
  const dockerImage = typeof input.docker_image === "string" ? input.docker_image : "";
  const effectiveGithubUrl = dockerImage
    ? null
    : githubUrl && !reconcileGithubUrl(githubUrl, existing?.github_url).skip
      ? githubUrl
      : existing?.github_url;
  const effectiveDockerImage = githubUrl ? null : dockerImage || existing?.docker_image;
  const credentialId =
    input.source_credential_id === undefined
      ? (existing?.source_credential_id ?? undefined)
      : typeof input.source_credential_id === "number"
        ? input.source_credential_id
        : undefined;
  if (validationError) {
    checks.push({ name: "source", ok: false, code: "invalid_request" });
  } else if (
    !effectiveGithubUrl &&
    !effectiveDockerImage &&
    (!existing || (shouldRun && !existing.image_tag))
  ) {
    blockers.push({
      code: "source_required",
      message: "Provide exactly one of github_url or docker_image.",
    });
    checks.push({ name: "source", ok: false, code: "source_required" });
  } else if (
    !dockerImage &&
    credentialId !== undefined &&
    (!shouldRun || !effectiveGithubUrl) &&
    !db.query("SELECT 1 FROM source_credentials WHERE id = ?").get(credentialId)
  ) {
    const code = "credential_not_found";
    blockers.push({
      code,
      message: sourceCredentialMessage({ code, source_credential_id: credentialId }),
      source_credential_id: credentialId,
    });
    checks.push({ name: "source", ok: false, code });
  } else if (effectiveGithubUrl) {
    if (!shouldRun) {
      checks.push({
        name: "source",
        ok: true,
        kind: "github",
        deferred: true,
        message: "Source credential readiness will be checked when the project runs.",
      });
    } else {
      const resolved = resolveCredentialForBuild(effectiveGithubUrl, credentialId);
      if (!resolved.ok) {
        const { code, ...details } = resolved;
        blockers.push({ code, message: sourceCredentialMessage(resolved), ...details });
        checks.push({ name: "source", ok: false, code: resolved.code });
      } else {
        const parsed = parseRepoUrl(effectiveGithubUrl);
        checks.push({
          name: "source",
          ok: true,
          kind: "github",
          hostname: parsed.ok ? parsed.value.hostname : "legacy",
          ...(credentialId === undefined ? {} : { source_credential_id: credentialId }),
        });
      }
    }
  } else if (effectiveDockerImage) {
    checks.push({ name: "source", ok: true, kind: "docker_image", image: effectiveDockerImage });
  } else {
    checks.push({
      name: "source",
      ok: true,
      kind: shouldRun ? "cached_image" : "configuration_only",
    });
  }

  return {
    ready: blockers.length === 0,
    action: existing ? "update" : "create",
    project_name: name,
    project_id: existing?.id ?? null,
    checks,
    blockers,
    next_action:
      blockers[0]?.message ??
      `Call moor_deploy with update_existing=${existing ? "true" : "false"}.`,
  };
}

function sourceCredentialMessage(result: {
  code: string;
  source_credential_id?: number;
  state?: string;
}): string {
  switch (result.code) {
    case "credential_not_found":
      return `Source credential ${result.source_credential_id ?? ""} was not found.`;
    case "credential_host_mismatch":
      return `Source credential ${result.source_credential_id ?? ""} does not match the repository host.`;
    case "credential_not_active":
      return `Source credential ${result.source_credential_id ?? ""} is ${result.state ?? "not active"}.`;
    case "embedded_credentials_conflict":
      return "The repository URL embeds credentials and cannot be used with source_credential_id.";
    default:
      return `Source check failed with code=${result.code}.`;
  }
}
