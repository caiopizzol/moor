import { parseRepoUrl } from "./source-check";
import type { StoredCredential } from "./source-credentials-db";
import { getStoredCredentialById } from "./source-credentials-db";

export type BuildCloneInfo = {
  cloneUrl: string;

  used_credential_id: number | null;
};

export type ResolveFailure =
  | { ok: false; code: "invalid_url"; reason: string }
  | { ok: false; code: "credential_not_found"; source_credential_id: number }
  | {
      ok: false;
      code: "credential_host_mismatch";
      source_credential_id: number;
      credential_hostname: string;
      request_hostname: string;
    }
  | { ok: false; code: "credential_not_active"; source_credential_id: number; state: string }
  | {
      ok: false;
      code: "embedded_credentials_conflict";
      source_credential_id: number;
    };

export type ResolveResult = { ok: true; value: BuildCloneInfo } | ResolveFailure;

export function resolveCredentialForBuild(
  github_url: string,
  source_credential_id: number | undefined,
): ResolveResult {
  if (hasEmbeddedCredentials(github_url)) {
    if (source_credential_id !== undefined) {
      return {
        ok: false,
        code: "embedded_credentials_conflict",
        source_credential_id,
      };
    }
    return {
      ok: true,
      value: { cloneUrl: github_url, used_credential_id: null },
    };
  }

  const parsed = parseRepoUrl(github_url);
  if (!parsed.ok) {
    return { ok: false, code: "invalid_url", reason: parsed.reason };
  }
  const repo = parsed.value;

  if (source_credential_id === undefined) {
    return {
      ok: true,
      value: { cloneUrl: repo.httpsCloneUrl, used_credential_id: null },
    };
  }

  const stored = getStoredCredentialById(source_credential_id);
  if (!stored) {
    return { ok: false, code: "credential_not_found", source_credential_id };
  }
  if (stored.hostname !== repo.hostname) {
    return {
      ok: false,
      code: "credential_host_mismatch",
      source_credential_id,
      credential_hostname: stored.hostname,
      request_hostname: repo.hostname,
    };
  }
  if (stored.state !== "active") {
    return {
      ok: false,
      code: "credential_not_active",
      source_credential_id: stored.id,
      state: stored.state,
    };
  }
  return {
    ok: true,
    value: {
      cloneUrl: synthesizeCredentialedUrl(repo.httpsCloneUrl, stored),
      used_credential_id: stored.id,
    },
  };
}

function synthesizeCredentialedUrl(httpsCloneUrl: string, stored: StoredCredential): string {
  const url = new URL(httpsCloneUrl);
  url.username = stored.username;
  url.password = stored.secret;
  return url.toString();
}

function hasEmbeddedCredentials(url: string): boolean {
  try {
    const u = new URL(url);
    return u.username !== "" || u.password !== "";
  } catch {
    return false;
  }
}
