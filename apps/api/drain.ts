import { writeLog } from "./log";
import db from "./db";
import { readPackageVersion } from "./update-status";

export type DrainState = {
  enabled: boolean;
  reason: string | null;
  started_at: string | null;
  expires_at: string | null;
  clear_after_version: string | null;
};

export const DRAIN_TTL_DEFAULT_MINUTES = 30;

export const DRAIN_TTL_MIN_MINUTES = 0.05;

export const DRAIN_TTL_MAX_MINUTES = 7 * 24 * 60;

export function parseTtlMinutes(input: number | undefined | null): number {
  if (input === undefined || input === null) return DRAIN_TTL_DEFAULT_MINUTES;
  if (typeof input !== "number" || !Number.isFinite(input)) return DRAIN_TTL_DEFAULT_MINUTES;
  if (input < DRAIN_TTL_MIN_MINUTES) return DRAIN_TTL_MIN_MINUTES;
  if (input > DRAIN_TTL_MAX_MINUTES) return DRAIN_TTL_MAX_MINUTES;
  return input;
}

export function isActive(state: DrainState, nowMs: number = Date.now()): boolean {
  if (!state.enabled) return false;
  if (!state.expires_at) return true;
  return Date.parse(state.expires_at) > nowMs;
}

export function shouldClearForVersion(state: DrainState, currentVersion: string): boolean {
  if (!state.enabled) return false;
  if (!state.clear_after_version) return false;
  return state.clear_after_version === currentVersion;
}

export function drainResponseBody(state: DrainState): {
  error: string;
  reason: string | null;
  expires_at: string | null;
  hint: string;
} {
  return {
    error: "moor is draining",
    reason: state.reason,
    expires_at: state.expires_at,
    hint: "run moor server drain disable to re-enable",
  };
}

type DrainRow = {
  enabled: number;
  reason: string | null;
  started_at: string | null;
  expires_at: string | null;
  clear_after_version: string | null;
};

const EMPTY_STATE: DrainState = {
  enabled: false,
  reason: null,
  started_at: null,
  expires_at: null,
  clear_after_version: null,
};

function readRow(): DrainState {
  const row = db
    .query<DrainRow, import("bun:sqlite").SQLQueryBindings[]>(
      "SELECT * FROM drain_state WHERE id = 1",
    )
    .get();
  if (!row) return EMPTY_STATE;
  return {
    enabled: row.enabled === 1,
    reason: row.reason,
    started_at: row.started_at,
    expires_at: row.expires_at,
    clear_after_version: row.clear_after_version,
  };
}

export function getDrainState(): DrainState {
  const state = readRow();
  if (state.enabled && state.expires_at && Date.parse(state.expires_at) <= Date.now()) {
    disableDrain();
    return EMPTY_STATE;
  }
  return state;
}

export function enableDrain(input: {
  reason?: string;
  ttl_minutes?: number;
  clear_after_version?: string;
}): DrainState {
  const ttlMin = parseTtlMinutes(input.ttl_minutes);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + ttlMin * 60_000);
  db.query(
    `INSERT INTO drain_state (id, enabled, reason, started_at, expires_at, clear_after_version)
     VALUES (1, 1, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       enabled = 1,
       reason = excluded.reason,
       started_at = excluded.started_at,
       expires_at = excluded.expires_at,
       clear_after_version = excluded.clear_after_version`,
  ).run(
    input.reason ?? null,
    now.toISOString(),
    expiresAt.toISOString(),
    input.clear_after_version ?? null,
  );
  return getDrainState();
}

export function disableDrain(): void {
  db.query(
    `INSERT INTO drain_state (id, enabled, reason, started_at, expires_at, clear_after_version)
     VALUES (1, 0, NULL, NULL, NULL, NULL)
     ON CONFLICT(id) DO UPDATE SET
       enabled = 0,
       reason = NULL,
       started_at = NULL,
       expires_at = NULL,
       clear_after_version = NULL`,
  ).run();
}

export function maybeAutoClearForBoot(version: string = readPackageVersion()): boolean {
  const state = readRow();
  if (shouldClearForVersion(state, version)) {
    disableDrain();
    writeLog(
      `[drain] auto-cleared on boot: clear_after_version=${state.clear_after_version} matched running ${version}`,
    );
    return true;
  }
  return false;
}

export function requireNotDraining(): Response | null {
  const state = getDrainState();
  if (!isActive(state)) return null;
  return Response.json(drainResponseBody(state), { status: 503 });
}
