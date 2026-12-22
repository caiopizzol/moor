import { activeBuildRuns } from "./build-runs";
import db from "./db";
import { requireNotDraining } from "./drain";
import type { Project } from "./deploy";
import { resolveCredentialForBuild } from "./source-credential-resolver";
import { reconcileGithubUrl } from "./redact";
import { type CheckRequest, type CheckResult, parseRepoUrl } from "./source-check";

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

  const existing = findProject(input);
  const updateExisting = input.update_existing === true;
  if (existing && !updateExisting) {
    blockers.push({
      code: "project_exists",
      message: `Project "${name}" already exists. Pass update_existing: true (moor project deploy ${name} --update-existing) to update it.`,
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

  const {
    githubUrl: effectiveGithubUrl,
    dockerImage: effectiveDockerImage,
    credentialId,
  } = effectiveSource(input, existing);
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
    !input.docker_image &&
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
      `Run moor project deploy ${name}${existing ? " --update-existing" : ""}${shouldRun ? "" : " --no-run"} with the same options.`,
  };
}

function findProject(input: Record<string, unknown>): Project | null {
  const name = typeof input.name === "string" ? input.name : "";
  return db
    .query<Project, import("bun:sqlite").SQLQueryBindings[]>(
      "SELECT * FROM projects WHERE name = ?",
    )
    .get(name);
}

function effectiveSource(input: Record<string, unknown>, existing: Project | null) {
  const githubUrl = typeof input.github_url === "string" ? input.github_url : "";
  const dockerImage = typeof input.docker_image === "string" ? input.docker_image : "";
  const requestedCredential = input.source_credential_id;
  return {
    githubUrl: dockerImage
      ? null
      : githubUrl && !reconcileGithubUrl(githubUrl, existing?.github_url).skip
        ? githubUrl
        : existing?.github_url,
    dockerImage: githubUrl ? null : dockerImage || existing?.docker_image,
    credentialId:
      requestedCredential === undefined
        ? (existing?.source_credential_id ?? undefined)
        : typeof requestedCredential === "number"
          ? requestedCredential
          : undefined,
  };
}

export async function checkRepository(
  plan: DeployPreflightPlan,
  input: Record<string, unknown>,
  checkSource: (request: CheckRequest) => Promise<CheckResult>,
): Promise<{ plan: DeployPreflightPlan; branch?: string }> {
  const existing = findProject(input);
  const { githubUrl, credentialId } = effectiveSource(input, existing);
  if (!plan.ready || input.run === false || !githubUrl || !parseRepoUrl(githubUrl).ok) {
    return { plan };
  }

  const requestedBranch = typeof input.branch === "string" ? input.branch : undefined;
  const branch = requestedBranch ?? existing?.branch;
  const request = { github_url: githubUrl, source_credential_id: credentialId };
  let result = await checkSource({ ...request, branch: listedRef(branch) });
  if (result.ok && branch === undefined && !result.default_branch) {
    result = await checkSource({ ...request, branch: "main" });
  }
  const blocker = repositoryBlocker(result);
  if (blocker) {
    return {
      plan: {
        ...plan,
        ready: false,
        checks: [...plan.checks, { name: "repository", ok: false, code: blocker.code }],
        blockers: [blocker],
        next_action: blocker.message,
      },
    };
  }

  const deployBranch = branch ?? (result.ok ? result.default_branch : undefined);
  const check: DeployPreflightCheck = result.ok
    ? { name: "repository", ok: true, branch: deployBranch }
    : {
        name: "repository",
        ok: true,
        code: result.code,
        message: "Could not reach the repository to check it. The build will try again.",
      };
  return { plan: { ...plan, checks: [...plan.checks, check] }, branch: deployBranch };
}

function listedRef(branch: string | undefined): string | undefined {
  const ref = branch?.split(":")[0];
  return !ref || /^(HEAD|[0-9a-f]{40}|[0-9a-f]{64})$/.test(ref) ? undefined : ref;
}

function repositoryBlocker(result: CheckResult): DeployPreflightBlocker | null {
  if (result.ok) {
    const id = result.auto_selected_credential_id;
    if (id === undefined) return null;
    return {
      code: "source_credential_required",
      message: `This repository is private. Pass source_credential_id=${id} (moor project deploy <name> --source-credential-id ${id}) to use the saved credential that can read it.`,
      suggested_source_credential_id: id,
    };
  }
  switch (result.code) {
    case "network_unreachable":
    case "git_error":
    case "invalid_url":
      return null;
    case "source_credential_required":
    case "source_access_denied_or_not_found":
      return {
        ...result,
        message:
          "This repository is private or does not exist. Check the URL, or add a source credential that can read it and pass its source_credential_id.",
      };
    case "source_credential_ambiguous":
      return {
        ...result,
        message: `This repository is private and several saved credentials could match. Pass one as source_credential_id: ${result.candidates.map(({ id, label }) => `${id} (${label})`).join(", ")}.`,
      };
    case "branch_not_found":
      return {
        ...result,
        message: `Branch "${result.branch}" does not exist in this repository. Pass an existing branch.`,
      };
    case "clone_auth_failed":
      return {
        ...result,
        message: `The Git host rejected source credential ${result.source_credential_id ?? ""}. Replace its token, then check it again.`,
      };
    case "repo_not_found_or_not_scoped":
      return {
        ...result,
        message: `Source credential ${result.source_credential_id ?? ""} cannot read this repository. Check the URL and the token's repository access.`,
      };
    case "credential_not_found":
    case "credential_host_mismatch":
    case "credential_not_active":
      return { ...result, message: sourceCredentialMessage(result) };
  }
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
