import type { DeployRequest } from "../../packages/contract/src/index";
import { activeBuildRuns } from "./build-runs";
import db from "./db";
import type { Project } from "./deploy";
import { resolveCredentialForBuild } from "./source-credential-resolver";
import { reconcileGithubUrl } from "./redact";
import { type CheckRequest, type CheckResult, parseRepoUrl } from "./source-check";

export type DeployBlocker = {
  code: string;
  message: string;
  [key: string]: unknown;
};

type DeployCheck = { ok: true; branch?: string } | { ok: false; blocker: DeployBlocker };

export async function checkDeploy(
  input: DeployRequest,
  checkSource: (request: CheckRequest) => Promise<CheckResult>,
): Promise<DeployCheck> {
  const existing = db
    .query<Project, import("bun:sqlite").SQLQueryBindings[]>(
      "SELECT * FROM projects WHERE name = ?",
    )
    .get(input.name);
  const source = effectiveSource(input, existing);
  const blocker = findLocalBlocker(input, existing, source);
  if (blocker) return { ok: false, blocker };

  const { githubUrl, credentialId } = source;
  if (input.run === false || !githubUrl || !parseRepoUrl(githubUrl).ok) return { ok: true };

  const branch = input.branch ?? existing?.branch;
  const request = { github_url: githubUrl, source_credential_id: credentialId };
  let result = await checkSource({ ...request, branch: listedRef(branch) });
  if (result.ok && branch === undefined && !result.default_branch) {
    result = await checkSource({ ...request, branch: "main" });
  }
  const repository = repositoryBlocker(result);
  if (repository) return { ok: false, blocker: repository };
  return { ok: true, branch: branch ?? (result.ok ? result.default_branch : undefined) };
}

function findLocalBlocker(
  input: DeployRequest,
  existing: Project | null,
  { githubUrl, dockerImage, credentialId }: ReturnType<typeof effectiveSource>,
): DeployBlocker | null {
  if (existing && !input.update_existing) {
    return {
      code: "project_exists",
      message: `Project "${input.name}" already exists. Pass update_existing: true (moor project deploy ${input.name} --update-existing) to update it.`,
      project_id: existing.id,
    };
  }

  const shouldRun = input.run !== false;
  if (
    existing &&
    shouldRun &&
    Array.from(activeBuildRuns.values()).some((run) => run.projectId === existing.id)
  ) {
    return {
      code: "deployment_in_progress",
      message:
        "A deployment is already running for this project. Inspect its latest run before retrying.",
      project_id: existing.id,
    };
  }

  const domain =
    input.domain === undefined ? existing?.domain : input.domain?.trim().toLowerCase() || null;
  if (domain) {
    const conflict = db
      .query<{ id: number; name: string }, import("bun:sqlite").SQLQueryBindings[]>(
        "SELECT id, name FROM projects WHERE lower(trim(domain)) = ? AND id != ? LIMIT 1",
      )
      .get(domain, existing?.id ?? -1);
    if (conflict) {
      return {
        code: "domain_in_use",
        message: `Domain "${domain}" is already used by project "${conflict.name}" (id=${conflict.id}).`,
        project_id: conflict.id,
      };
    }
  }

  if (!githubUrl && !dockerImage && (!existing || (shouldRun && !existing.image_tag))) {
    return {
      code: "source_required",
      message: "Provide exactly one of github_url or docker_image.",
    };
  }
  if (githubUrl && shouldRun) {
    const resolved = resolveCredentialForBuild(githubUrl, credentialId);
    if (resolved.ok) return null;
    const { code, ...details } = resolved;
    return { code, message: sourceCredentialMessage(resolved), ...details };
  }
  if (
    !input.docker_image &&
    credentialId !== undefined &&
    !db.query("SELECT 1 FROM source_credentials WHERE id = ?").get(credentialId)
  ) {
    const code = "credential_not_found";
    return {
      code,
      message: sourceCredentialMessage({ code, source_credential_id: credentialId }),
      source_credential_id: credentialId,
    };
  }
  return null;
}

function effectiveSource(input: DeployRequest, existing: Project | null) {
  const { github_url: githubUrl, docker_image: dockerImage } = input;
  return {
    githubUrl: dockerImage
      ? null
      : githubUrl && !reconcileGithubUrl(githubUrl, existing?.github_url).skip
        ? githubUrl
        : existing?.github_url,
    dockerImage: githubUrl ? null : dockerImage || existing?.docker_image,
    credentialId:
      (input.source_credential_id === undefined
        ? existing?.source_credential_id
        : input.source_credential_id) ?? undefined,
  };
}

function listedRef(branch: string | undefined): string | undefined {
  const ref = branch?.split(":")[0];
  return !ref || /^(HEAD|[0-9a-f]{40}|[0-9a-f]{64})$/.test(ref) ? undefined : ref;
}

function repositoryBlocker(result: CheckResult): DeployBlocker | null {
  if (result.ok) {
    const id = result.auto_selected_credential_id;
    if (id === undefined) return null;
    return {
      code: "source_credential_required",
      message: `This repository is private. Pass source_credential_id=${id} (add --source-credential-id ${id} to moor project deploy) to use the saved credential that can read it.`,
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
