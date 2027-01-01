import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ComposeContext, DiscoveryResult, MountRecord } from "./compose-context";
import { discoverComposeContext } from "./compose-context";
import { DEFAULT_KEEP_BACKUPS, defaultBackupDir, runBackup } from "./db-backup";
import { SOCKET as SOCKET_PATH } from "./docker";
import { realInspect, type Inspector } from "./status-reconciler";
import { runScheduledIngest } from "./update-marker";
import { readJsonValue } from "./http";
import { disableDrain, enableDrain } from "./drain";
import {
  finalizeAudit,
  hasInProgressAudit,
  insertAuditInProgress,
  pendingLaunches,
  setBackupPath,
} from "./update-audit";
import {
  buildUpdateStatus,
  getCurrentImageInfo,
  readPackageVersion,
  realGhcrFetch,
  type UpdateStatusResponse,
} from "./update-status";

export const TARGET_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

export const ACTIVE_WORK_REASON_PATTERN =
  /build\/pull in flight|async exec in flight|cron run in flight|project terminal\(s\) open/;
export const BACKUP_REASON_PATTERN = /no recent DB backup|last backup \d+h ago/;

export function isValidDigest(s: string | null | undefined): s is string {
  return typeof s === "string" && TARGET_DIGEST_RE.test(s);
}

export const SERVICE_NAME_RE = /^[a-zA-Z0-9_-]+$/;
export function isValidServiceName(s: string): boolean {
  return SERVICE_NAME_RE.test(s);
}

export type UpdateContext = {
  audit_id: number;
  target_digest: string;
  prev_image_id: string | null;
  service: string;
  working_dir: string;
  config_files: string[];
  data_mount: MountRecord;
  network: string;
};

export function buildUpdateContextJson(ctx: UpdateContext): string {
  return `${JSON.stringify(ctx, null, 2)}\n`;
}

export function contextFilePath(dir: string, auditId: number): string {
  return join(dir, `.update-context-${auditId}.json`);
}

export type ApplyInput = {
  target_digest?: string;
};

export type ApplyError =
  | { code: "preflight_failed"; reason: string; unsafe_reasons?: string[] }
  | { code: "context_failed"; reason: string }
  | { code: "current_image_unknown"; reason: string }
  | { code: "already_in_progress" }
  | { code: "race_active_work"; counts: Record<string, number> }
  | { code: "backup_failed"; reason: string }
  | { code: "respawner_launch_failed"; reason: string };

export type ApplyResult = { ok: true; audit_id: number } | { ok: false; error: ApplyError };

export type RespawnerLaunchOpts = {
  audit_id: number;
  respawner_image: string;
  working_dir: string;
  data_mount: MountRecord;
  network: string;
};

export type RespawnerLauncher = (opts: RespawnerLaunchOpts) => Promise<void>;

export type ApplyDeps = {
  getStatus: () => Promise<UpdateStatusResponse>;
  discoverContext: () => Promise<DiscoveryResult>;
  getCurrentImage: () => Promise<{
    image_id: string | null;
    repo_digest: string | null;
    started_at: string;
  }>;
  takeBackup: (dir: string) => Promise<{ path: string }>;
  writeFile: (path: string, content: string) => void;
  launchRespawner: RespawnerLauncher;
  inspectRespawner: Inspector;
  resolveDataDir: () => string;

  runningVersion: () => string;
};

function makeDefaultDeps(): ApplyDeps {
  return {
    getStatus: () => buildUpdateStatus(realGhcrFetch),
    discoverContext: () => discoverComposeContext(),
    getCurrentImage: () => getCurrentImageInfo(),
    takeBackup: async (dir) => {
      const r = runBackup({ dir, keep: DEFAULT_KEEP_BACKUPS });
      return { path: r.path };
    },
    writeFile: (path, content) => writeFileSync(path, content, { mode: 0o600 }),

    inspectRespawner: realInspect,
    launchRespawner: (opts) => realLaunchRespawner(opts),
    resolveDataDir: defaultBackupDir,
    runningVersion: readPackageVersion,
  };
}

const DRAIN_REASON = (auditId: number) => `update in progress (audit_id=${auditId})`;
const DRAIN_TTL_MIN = 30;

export async function applyUpdate(
  input: ApplyInput,
  partialDeps?: Partial<ApplyDeps>,
): Promise<ApplyResult> {
  const deps: ApplyDeps = { ...makeDefaultDeps(), ...partialDeps };

  const status = await deps.getStatus();

  if (status.available.update_available === null) {
    return {
      ok: false,
      error: {
        code: "preflight_failed",
        reason:
          status.available.registry_error ??
          "update_available is unknown (locally-built image?). Update Moor with docker compose instead.",
      },
    };
  }

  const activeWorkReasons: string[] = [];
  const unknownReasons: string[] = [];
  for (const reason of status.unsafe_reasons) {
    if (ACTIVE_WORK_REASON_PATTERN.test(reason)) {
      activeWorkReasons.push(reason);
    } else if (BACKUP_REASON_PATTERN.test(reason)) {
    } else {
      unknownReasons.push(reason);
    }
  }
  if (unknownReasons.length > 0) {
    return {
      ok: false,
      error: {
        code: "preflight_failed",
        reason: `unsafe_reasons not in active_work or backup category; refusing to silently accept: ${unknownReasons.join("; ")}. Review and add explicit handling.`,
        unsafe_reasons: status.unsafe_reasons,
      },
    };
  }
  if (activeWorkReasons.length > 0) {
    return {
      ok: false,
      error: {
        code: "preflight_failed",
        reason: `active work in flight: ${activeWorkReasons.join("; ")}. Wait for it to finish or stop it, then try again.`,
        unsafe_reasons: status.unsafe_reasons,
      },
    };
  }

  if (status.available.update_available === false && input.target_digest === undefined) {
    return {
      ok: false,
      error: {
        code: "preflight_failed",
        reason:
          "already on the latest digest; no update to apply. Pass an explicit target_digest (moor server update apply --target-digest sha256:<64 lowercase hex characters>) if you want to re-apply intentionally.",
      },
    };
  }

  const candidateDigest = input.target_digest ?? status.available.latest_digest;
  if (!isValidDigest(candidateDigest)) {
    return {
      ok: false,
      error: {
        code: "preflight_failed",
        reason: `target_digest not a valid sha256:<64 hex>: ${JSON.stringify(candidateDigest)}`,
      },
    };
  }
  const targetDigest: string = candidateDigest;

  const ctx = await deps.discoverContext();
  if (!ctx.ok) {
    return { ok: false, error: { code: "context_failed", reason: ctx.error.message } };
  }
  const { labels } = ctx.context;

  if (!isValidServiceName(labels.service)) {
    return {
      ok: false,
      error: {
        code: "context_failed",
        reason: `service name from compose label is not safe to interpolate: ${JSON.stringify(labels.service)}`,
      },
    };
  }

  const current = await deps.getCurrentImage();
  if (!current.image_id) {
    return {
      ok: false,
      error: {
        code: "current_image_unknown",
        reason:
          "could not inspect own container to capture prev_image_id (HOSTNAME unset or Docker unreachable)",
      },
    };
  }

  if (hasInProgressAudit()) await runScheduledIngest(deps.resolveDataDir(), deps.inspectRespawner);
  if (hasInProgressAudit()) {
    return { ok: false, error: { code: "already_in_progress" } };
  }
  const auditId = insertAuditInProgress({
    from_digest: current.repo_digest,
    to_digest: targetDigest,
    prev_image_id: current.image_id,
  });

  pendingLaunches.add(auditId);
  try {
    return await launchUpdate(deps, auditId, targetDigest, current.image_id, ctx.context);
  } finally {
    pendingLaunches.delete(auditId);
  }
}

async function launchUpdate(
  deps: ApplyDeps,
  auditId: number,
  targetDigest: string,
  prevImageId: string,
  { labels, data_mount, default_network }: ComposeContext,
): Promise<ApplyResult> {
  enableDrain({ reason: DRAIN_REASON(auditId), ttl_minutes: DRAIN_TTL_MIN });

  const failAndReturn = (error: ApplyError, errorLog: string): ApplyResult => {
    finalizeAudit(auditId, "failed", { error_log: errorLog });
    disableDrain();
    return { ok: false, error };
  };

  const post = await deps.getStatus();
  const stillActive = {
    builds_in_flight: post.active_work.builds_in_flight,
    execs_in_flight: post.active_work.execs_in_flight,
    crons_in_flight: post.active_work.crons_in_flight,
    terminals_open: post.active_work.terminals_open,
  };
  const anyActive =
    stillActive.builds_in_flight +
      stillActive.execs_in_flight +
      stillActive.crons_in_flight +
      stillActive.terminals_open >
    0;
  if (anyActive) {
    return failAndReturn(
      { code: "race_active_work", counts: stillActive },
      `race: active work appeared after drain enable: ${JSON.stringify(stillActive)}`,
    );
  }

  const dataDir = deps.resolveDataDir();
  let backupPath: string;
  try {
    const result = await deps.takeBackup(dataDir);
    backupPath = result.path;
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    return failAndReturn(
      { code: "backup_failed", reason },
      `fresh backup failed before respawner launch: ${reason}`,
    );
  }
  setBackupPath(auditId, backupPath);

  const ctxPath = contextFilePath(dataDir, auditId);
  try {
    const contextJson = buildUpdateContextJson({
      audit_id: auditId,
      target_digest: targetDigest,
      prev_image_id: prevImageId,
      service: labels.service,
      working_dir: labels.working_dir,
      config_files: labels.config_files,
      data_mount,
      network: default_network,
    });
    deps.writeFile(ctxPath, contextJson);
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    return failAndReturn(
      { code: "respawner_launch_failed", reason },
      `failed to write context before launching respawner: ${reason}`,
    );
  }

  const respawnerImage = `ghcr.io/caiopizzol/moor-respawner:${deps.runningVersion()}`;
  try {
    await deps.launchRespawner({
      audit_id: auditId,
      respawner_image: respawnerImage,
      working_dir: labels.working_dir,
      data_mount,
      network: default_network,
    });
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    return failAndReturn(
      { code: "respawner_launch_failed", reason },
      `respawner launch failed: ${reason}`,
    );
  }

  return { ok: true, audit_id: auditId };
}

async function dockerPullImage(image: string): Promise<void> {
  const lastSlash = image.lastIndexOf("/");
  const lastColon = image.lastIndexOf(":");
  const hasTag = lastColon > lastSlash;
  const fromImage = hasTag ? image.slice(0, lastColon) : image;
  const tag = hasTag ? image.slice(lastColon + 1) : "latest";

  const url = `http://localhost/v1.44/images/create?fromImage=${encodeURIComponent(
    fromImage,
  )}&tag=${encodeURIComponent(tag)}`;
  const res = await fetch(url, {
    method: "POST",
    unix: SOCKET_PATH,

    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) {
    throw new Error(`pull ${image} failed: HTTP ${res.status} ${await res.text()}`);
  }

  const text = await res.text();
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    try {
      const parsed: unknown = JSON.parse(t);
      const obj = isRecord(parsed) ? parsed : {};
      const error = typeof obj.error === "string" ? obj.error : undefined;
      const errorDetail =
        isRecord(obj.errorDetail) && typeof obj.errorDetail.message === "string"
          ? obj.errorDetail.message
          : undefined;
      if (error || errorDetail) {
        throw new Error(`pull ${image}: ${error ?? errorDetail ?? "unknown error"}`);
      }
    } catch (e) {
      if (e instanceof Error && e.message.startsWith(`pull ${image}:`)) throw e;
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type DockerMount =
  | { Type: "bind"; Source: string; Target: string; ReadOnly: boolean }
  | { Type: "volume"; Source: string; Target: string; ReadOnly: boolean };

function buildMounts(opts: RespawnerLaunchOpts): DockerMount[] {
  const mounts: DockerMount[] = [
    {
      Type: "bind",
      Source: "/var/run/docker.sock",
      Target: "/var/run/docker.sock",
      ReadOnly: false,
    },

    {
      Type: "bind",
      Source: opts.working_dir,
      Target: opts.working_dir,
      ReadOnly: true,
    },
  ];

  if (opts.data_mount.type === "volume") {
    mounts.push({
      Type: "volume",
      Source: opts.data_mount.name,
      Target: opts.data_mount.destination,
      ReadOnly: false,
    });
  } else {
    mounts.push({
      Type: "bind",
      Source: opts.data_mount.source,
      Target: opts.data_mount.destination,
      ReadOnly: false,
    });
  }
  return mounts;
}

async function dockerCreateAndStart(opts: RespawnerLaunchOpts): Promise<string> {
  const body = {
    Image: opts.respawner_image,
    Cmd: ["apply"],
    Env: [`MOOR_AUDIT_ID=${opts.audit_id}`],
    HostConfig: {
      Mounts: buildMounts(opts),
      NetworkMode: opts.network,
      RestartPolicy: { Name: "no" },

      AutoRemove: true,
    },
  };

  const name = `moor-respawner-${opts.audit_id}`;
  const createRes = await fetch(
    `http://localhost/v1.44/containers/create?name=${encodeURIComponent(name)}`,
    {
      method: "POST",
      unix: SOCKET_PATH,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (!createRes.ok) {
    throw new Error(`create ${name}: HTTP ${createRes.status} ${await createRes.text()}`);
  }
  const created = await readJsonValue(createRes);
  if (!isRecord(created) || typeof created.Id !== "string" || created.Id === "") {
    throw new Error(`create ${name}: Docker response missing string field Id`);
  }
  const containerId = created.Id;

  const startRes = await fetch(`http://localhost/v1.44/containers/${containerId}/start`, {
    method: "POST",
    unix: SOCKET_PATH,
    signal: AbortSignal.timeout(10_000),
  });
  if (!startRes.ok) {
    throw new Error(
      `start ${containerId.slice(0, 12)}: HTTP ${startRes.status} ${await startRes.text()}`,
    );
  }
  return containerId;
}

export const realLaunchRespawner: RespawnerLauncher = async (opts) => {
  await dockerPullImage(opts.respawner_image);
  await dockerCreateAndStart(opts);
};
