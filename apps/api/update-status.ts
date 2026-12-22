import { readFileSync } from "node:fs";
import { join } from "node:path";
import db, { requireRow } from "./db";
import { getLatestBackupInfo } from "./db-backup";
import { SOCKET as SOCKET_PATH } from "./docker";
import { getActiveSessionCount } from "./terminal-sessions";

export type UpdateStatusResponse = {
  current: {
    version: string;
    image_id: string | null;
    repo_digest: string | null;
    started_at: string;
  };
  available: {
    latest_tag: string;
    latest_digest: string | null;
    update_available: boolean | null;
    registry_error: string | null;
  };
  active_work: {
    builds_in_flight: number;
    execs_in_flight: number;
    crons_in_flight: number;
    terminals_open: number;
  };
  db_backup: {
    last_backup_at: string | null;
    age_seconds: number | null;
    location: string | null;
  };
  safe_to_update: boolean;
  unsafe_reasons: string[];
  recommended_command: string;
};

const RECOMMENDED_COMMAND =
  "docker compose pull moor && docker compose up -d --no-deps --wait moor";

const BACKUP_MAX_AGE_SECONDS = 24 * 60 * 60;

const REPO = "caiopizzol/moor";
const LATEST_TAG = "latest";

export function extractRepoDigest(repoDigests: string[] | null | undefined): string | null {
  if (!repoDigests || repoDigests.length === 0) return null;
  for (const d of repoDigests) {
    if (typeof d === "string" && d.includes("@sha256:")) return d;
  }
  return null;
}

export function compareForUpdate(
  currentRepoDigest: string | null,
  latestDigest: string | null,
): boolean | null {
  if (!currentRepoDigest || !latestDigest) return null;

  const currentSha = currentRepoDigest.includes("@")
    ? currentRepoDigest.split("@")[1]
    : currentRepoDigest;
  const latestSha = latestDigest.includes("@") ? latestDigest.split("@")[1] : latestDigest;
  return currentSha !== latestSha;
}

export function buildUnsafeReasons(input: {
  builds_in_flight: number;
  execs_in_flight: number;
  crons_in_flight: number;
  terminals_open: number;
  backup_age_seconds: number | null;
}): string[] {
  const reasons: string[] = [];
  if (input.builds_in_flight > 0) {
    reasons.push(`${input.builds_in_flight} build/pull in flight`);
  }
  if (input.execs_in_flight > 0) {
    reasons.push(`${input.execs_in_flight} async exec in flight`);
  }
  if (input.crons_in_flight > 0) {
    reasons.push(`${input.crons_in_flight} cron run in flight`);
  }
  if (input.terminals_open > 0) {
    reasons.push(`${input.terminals_open} project terminal(s) open`);
  }
  if (input.backup_age_seconds === null) {
    reasons.push(
      "no recent DB backup (run moor server backup or set MOOR_DB_BACKUP_INTERVAL_HOURS; see #90)",
    );
  } else if (input.backup_age_seconds > BACKUP_MAX_AGE_SECONDS) {
    const hours = Math.round(input.backup_age_seconds / 3600);
    reasons.push(`last backup ${hours}h ago (older than 24h)`);
  }
  return reasons;
}

export function readPackageVersion(): string {
  try {
    const path = join(import.meta.dir, "..", "..", "package.json");
    const json: unknown = JSON.parse(readFileSync(path, "utf-8"));
    return isRecord(json) && typeof json.version === "string" ? json.version : "unknown";
  } catch {
    return "unknown";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function dockerJson(path: string): Promise<unknown> {
  const res = await fetch(`http://localhost${path}`, {
    unix: SOCKET_PATH,
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error(`docker ${path} -> ${res.status}`);
  return await res.json();
}

function readRepoDigests(image: unknown): string[] | null {
  if (!isRecord(image) || !Array.isArray(image.RepoDigests)) return null;
  return image.RepoDigests.filter((d): d is string => typeof d === "string");
}

export async function getCurrentImageInfo(): Promise<{
  image_id: string | null;
  repo_digest: string | null;
  started_at: string;
}> {
  const hostname = process.env.HOSTNAME;
  if (!hostname) {
    return { image_id: null, repo_digest: null, started_at: "" };
  }
  try {
    const container = await dockerJson(`/v1.44/containers/${hostname}/json`);
    if (!isRecord(container) || typeof container.Image !== "string") {
      return { image_id: null, repo_digest: null, started_at: "" };
    }
    const imageId = container.Image;
    const state = container.State;
    const startedAt = isRecord(state) && typeof state.StartedAt === "string" ? state.StartedAt : "";
    try {
      const image = await dockerJson(`/v1.44/images/${imageId}/json`);
      return {
        image_id: imageId,
        repo_digest: extractRepoDigest(readRepoDigests(image)),
        started_at: startedAt,
      };
    } catch {
      return { image_id: imageId, repo_digest: null, started_at: startedAt };
    }
  } catch {
    return { image_id: null, repo_digest: null, started_at: "" };
  }
}

export type GhcrFetcher = () => Promise<
  { ok: true; digest: string } | { ok: false; error: string }
>;

export const realGhcrFetch: GhcrFetcher = async () => {
  try {
    const tokenRes = await fetch(`https://ghcr.io/token?scope=repository:${REPO}:pull`, {
      signal: AbortSignal.timeout(5000),
    });
    if (!tokenRes.ok) return { ok: false, error: `token: ${tokenRes.status}` };
    const tokenBody = await tokenRes.json();
    const token = isRecord(tokenBody) ? tokenBody.token : undefined;
    if (typeof token !== "string" || token === "")
      return { ok: false, error: "token response missing 'token' field" };

    const manifestRes = await fetch(`https://ghcr.io/v2/${REPO}/manifests/${LATEST_TAG}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: [
          "application/vnd.oci.image.index.v1+json",
          "application/vnd.oci.image.manifest.v1+json",
          "application/vnd.docker.distribution.manifest.v2+json",
          "application/vnd.docker.distribution.manifest.list.v2+json",
        ].join(", "),
      },
      signal: AbortSignal.timeout(5000),
    });
    if (!manifestRes.ok) return { ok: false, error: `manifest: ${manifestRes.status}` };
    const digest = manifestRes.headers.get("docker-content-digest");
    if (!digest)
      return { ok: false, error: "manifest response missing Docker-Content-Digest header" };
    return { ok: true, digest };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
};

export function getActiveWorkCounts(): UpdateStatusResponse["active_work"] {
  const builds = requireRow(
    db
      .query<{ n: number }, import("bun:sqlite").SQLQueryBindings[]>(
        "SELECT COUNT(*) as n FROM runs WHERE finished_at IS NULL AND cron_id IS NULL",
      )
      .get(),
  );
  const crons = requireRow(
    db
      .query<{ n: number }, import("bun:sqlite").SQLQueryBindings[]>(
        "SELECT COUNT(*) as n FROM runs WHERE finished_at IS NULL AND cron_id IS NOT NULL",
      )
      .get(),
  );
  const execs = requireRow(
    db
      .query<
        {
          n: number;
        },
        import("bun:sqlite").SQLQueryBindings[]
      >("SELECT COUNT(*) as n FROM exec_runs WHERE state = 'running'")
      .get(),
  );

  return {
    builds_in_flight: builds.n,
    execs_in_flight: execs.n,
    crons_in_flight: crons.n,
    terminals_open: getActiveSessionCount(),
  };
}

export function getDbBackupInfo(): UpdateStatusResponse["db_backup"] {
  return getLatestBackupInfo();
}

export async function buildUpdateStatus(
  ghcrFetch: GhcrFetcher = realGhcrFetch,
): Promise<UpdateStatusResponse> {
  const version = readPackageVersion();
  const [imageInfo, ghcr] = await Promise.all([getCurrentImageInfo(), ghcrFetch()]);
  const activeWork = getActiveWorkCounts();
  const backup = getDbBackupInfo();

  const latestDigest = ghcr.ok ? ghcr.digest : null;
  const registryError = ghcr.ok ? null : ghcr.error;

  const unsafe_reasons = buildUnsafeReasons({
    ...activeWork,
    backup_age_seconds: backup.age_seconds,
  });

  return {
    current: {
      version,
      image_id: imageInfo.image_id,
      repo_digest: imageInfo.repo_digest,
      started_at: imageInfo.started_at,
    },
    available: {
      latest_tag: LATEST_TAG,
      latest_digest: latestDigest,
      update_available: compareForUpdate(imageInfo.repo_digest, latestDigest),
      registry_error: registryError,
    },
    active_work: activeWork,
    db_backup: backup,
    safe_to_update: unsafe_reasons.length === 0,
    unsafe_reasons,
    recommended_command: RECOMMENDED_COMMAND,
  };
}
