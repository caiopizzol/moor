import {
  type LsRemoteRequest,
  type LsRemoteRunResult,
  type ParsedLsRemote,
  parseLsRemoteOutput,
  runGitLsRemote,
} from "./git-ls-remote";
import { type CredentialState, normalizeHostname } from "./source-auth";
import {
  type CredentialMetadata,
  getStoredCredentialById,
  listCredentialsByHostname,
  recordCheckResult,
  type StoredCredential,
} from "./source-credentials-db";

export type CheckRequest = {
  github_url: string;
  branch?: string;
  source_credential_id?: number;
};

export type CheckSuccess = {
  ok: true;
  reachable: true;
  default_branch?: string;
  head_sha?: string;
  ref_sha?: string;
  auto_selected_credential_id?: number;
};

export type CheckFailure =
  | { ok: false; code: "invalid_url"; reason: string }
  | { ok: false; code: "credential_not_found"; source_credential_id: number }
  | {
      ok: false;
      code: "credential_host_mismatch";
      source_credential_id: number;
      credential_hostname: string;
      request_hostname: string;
    }
  | { ok: false; code: "source_credential_required"; hostname: string }
  | {
      ok: false;
      code: "source_credential_ambiguous";
      hostname: string;
      candidates: Array<{ id: number; label: string }>;
    }
  | { ok: false; code: "credential_not_active"; source_credential_id: number; state: string }
  | { ok: false; code: "clone_auth_failed"; source_credential_id?: number }
  | { ok: false; code: "repo_not_found_or_not_scoped"; source_credential_id?: number }
  | { ok: false; code: "branch_not_found"; branch: string }
  | { ok: false; code: "network_unreachable" }
  | { ok: false; code: "source_access_denied_or_not_found" }
  | { ok: false; code: "git_error" };

export type CheckResult = CheckSuccess | CheckFailure;

export type LsRemoteRunner = (req: LsRemoteRequest) => Promise<LsRemoteRunResult>;

type ParsedRepoUrl = {
  hostname: string;
  owner: string;
  repo: string;
  httpsCloneUrl: string;
};

export function parseRepoUrl(
  url: string,
): { ok: true; value: ParsedRepoUrl } | { ok: false; reason: string } {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return { ok: false, reason: "github_url is not a valid URL" };
  }
  if (u.protocol !== "https:") {
    return { ok: false, reason: "github_url must use https://" };
  }
  if (u.search !== "") return { ok: false, reason: "github_url must not have a query string" };
  if (u.hash !== "") return { ok: false, reason: "github_url must not have a fragment" };
  if (u.username !== "" || u.password !== "") {
    return {
      ok: false,
      reason: "github_url must not embed credentials; use source_credential_id instead",
    };
  }
  const pathMatch = u.pathname.match(/^\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/);
  if (!pathMatch) {
    return { ok: false, reason: "github_url path must be /owner/repo (optional .git)" };
  }
  const [, owner, repo] = pathMatch;
  if (owner === undefined || repo === undefined) {
    return { ok: false, reason: "github_url path must be /owner/repo (optional .git)" };
  }
  const hostname = u.host.toLowerCase();
  return {
    ok: true,
    value: { hostname, owner, repo, httpsCloneUrl: `https://${hostname}/${owner}/${repo}` },
  };
}

function provenState(result: ParsedLsRemote): CredentialState | undefined {
  if (result.ok) return "active";
  return result.code === "clone_auth_failed" ? "failed" : undefined;
}

async function testCredential(
  runner: LsRemoteRunner,
  parsed: ParsedRepoUrl,
  branch: string | undefined,
  stored: StoredCredential,
): Promise<CheckResult> {
  const ref = branch ? `refs/heads/${branch}` : undefined;
  const run = await runner({
    url: parsed.httpsCloneUrl,
    ref,
    credential: { username: stored.username, secret: stored.secret },
  });
  const parsedOut = parseLsRemoteOutput(run, { ref, hasCredential: true });

  const status = parsedOut.ok ? "ok" : parsedOut.code;
  recordCheckResult(stored.id, { status, state: provenState(parsedOut) });

  if (parsedOut.ok) {
    return {
      ok: true,
      reachable: true,
      default_branch: parsedOut.default_branch,
      head_sha: parsedOut.head_sha,
      ref_sha: parsedOut.ref_sha,
    };
  }
  if (parsedOut.code === "branch_not_found") {
    return { ok: false, code: "branch_not_found", branch: branch ?? "" };
  }
  if (parsedOut.code === "clone_auth_failed" || parsedOut.code === "repo_not_found_or_not_scoped") {
    return { ok: false, code: parsedOut.code, source_credential_id: stored.id };
  }
  return { ok: false, code: parsedOut.code };
}

export async function performCheck(
  req: CheckRequest,
  runner: LsRemoteRunner = runGitLsRemote,
): Promise<CheckResult> {
  const parsedUrl = parseRepoUrl(req.github_url);
  if (!parsedUrl.ok) {
    return { ok: false, code: "invalid_url", reason: parsedUrl.reason };
  }
  const parsed = parsedUrl.value;

  if (req.source_credential_id !== undefined) {
    const stored = getStoredCredentialById(req.source_credential_id);
    if (!stored) {
      return {
        ok: false,
        code: "credential_not_found",
        source_credential_id: req.source_credential_id,
      };
    }
    if (stored.hostname !== parsed.hostname) {
      return {
        ok: false,
        code: "credential_host_mismatch",
        source_credential_id: req.source_credential_id,
        credential_hostname: stored.hostname,
        request_hostname: parsed.hostname,
      };
    }
    return testCredential(runner, parsed, req.branch, stored);
  }

  const ref = req.branch ? `refs/heads/${req.branch}` : undefined;
  const anonRun = await runner({ url: parsed.httpsCloneUrl, ref, credential: null });
  const anonParsed = parseLsRemoteOutput(anonRun, { ref, hasCredential: false });
  if (anonParsed.ok) {
    return {
      ok: true,
      reachable: true,
      default_branch: anonParsed.default_branch,
      head_sha: anonParsed.head_sha,
      ref_sha: anonParsed.ref_sha,
    };
  }
  if (anonParsed.code === "branch_not_found") {
    return { ok: false, code: "branch_not_found", branch: req.branch ?? "" };
  }
  if (anonParsed.code !== "source_access_denied_or_not_found") {
    return { ok: false, code: anonParsed.code };
  }

  const hostname = normalizeHostname(parsed.hostname);
  const candidates = listCredentialsByHostname(hostname);
  if (candidates.length > 1) {
    return {
      ok: false,
      code: "source_credential_ambiguous",
      hostname,
      candidates: candidates.map((c: CredentialMetadata) => ({ id: c.id, label: c.label })),
    };
  }
  const [sole] = candidates;
  if (!sole) {
    return { ok: false, code: "source_credential_required", hostname };
  }
  const stored = getStoredCredentialById(sole.id);
  if (!stored) {
    return { ok: false, code: "source_credential_required", hostname };
  }
  const tested = await testCredential(runner, parsed, req.branch, stored);
  if (tested.ok) {
    return { ...tested, auto_selected_credential_id: stored.id };
  }
  return tested;
}
