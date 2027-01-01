import { writeError, writeLog, writeWarn } from "./log";
import { readdirSync, readFileSync, renameSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import db from "./db";
import { disableDrain } from "./drain";
import { sweepArtifactsForAudit } from "./update-artifacts";
import { realInspect, type Inspector } from "./status-reconciler";
import { finalizeAudit, sweepStaleInProgress } from "./update-audit";

export const MARKER_PREFIX = ".update-result-";
export const MARKER_SUFFIX = ".json";
export const ACCEPTED_MARKER_STATES = [
  "success",
  "rolled_back",
  "rollback_failed",
  "failed",
] as const;
export type MarkerState = (typeof ACCEPTED_MARKER_STATES)[number];

export type MarkerPayload = {
  audit_id: number;
  state: MarkerState;
  error_log?: string | null;
  rollback_error?: string | null;
};

export type IngestResult =
  | { kind: "ingested"; audit_id: number; state: MarkerState; drain_cleared: boolean }
  | { kind: "stale_or_duplicate"; audit_id: number }
  | { kind: "unknown_audit"; audit_id: number; quarantined: string }
  | { kind: "malformed"; quarantined: string; reason: string }
  | { kind: "id_mismatch"; filename_id: number; payload_id: number; quarantined: string };

const AUDIT_ID_PATTERN = /^[1-9]\d*$/;

export function parseMarkerFilename(name: string): number | null {
  if (!name.startsWith(MARKER_PREFIX) || !name.endsWith(MARKER_SUFFIX)) return null;
  const middle = name.slice(MARKER_PREFIX.length, -MARKER_SUFFIX.length);
  if (!AUDIT_ID_PATTERN.test(middle)) return null;
  return Number(middle);
}

export function parseMarkerPayload(
  raw: unknown,
): { ok: true; payload: MarkerPayload } | { ok: false; reason: string } {
  if (!isRecord(raw)) {
    return { ok: false, reason: "payload must be a JSON object" };
  }
  const obj: Record<string, unknown> = raw;
  if (typeof obj.audit_id !== "number" || !Number.isInteger(obj.audit_id) || obj.audit_id <= 0) {
    return { ok: false, reason: "audit_id must be a positive integer" };
  }
  if (typeof obj.state !== "string" || !isMarkerState(obj.state)) {
    return {
      ok: false,
      reason: `state must be one of: ${ACCEPTED_MARKER_STATES.join(" | ")}`,
    };
  }
  const payload: MarkerPayload = {
    audit_id: obj.audit_id,
    state: obj.state,
  };
  if (obj.error_log !== undefined) {
    if (obj.error_log !== null && typeof obj.error_log !== "string") {
      return { ok: false, reason: "error_log must be string or null" };
    }
    payload.error_log = obj.error_log;
  }
  if (obj.rollback_error !== undefined) {
    if (obj.rollback_error !== null && typeof obj.rollback_error !== "string") {
      return { ok: false, reason: "rollback_error must be string or null" };
    }
    payload.rollback_error = obj.rollback_error;
  }
  return { ok: true, payload };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMarkerState(value: unknown): value is MarkerState {
  return ACCEPTED_MARKER_STATES.some((state) => state === value);
}

function quarantine(filePath: string, reason: string): string {
  const bad = `${filePath}.bad.${Date.now()}`;
  try {
    renameSync(filePath, bad);
  } catch (e) {
    try {
      unlinkSync(filePath);
    } catch {}
    writeWarn(
      `[update-marker] quarantine rename failed for ${basename(filePath)}; unlinked instead:`,
      e instanceof Error ? e.message : e,
    );
    return filePath;
  }
  writeWarn(`[update-marker] quarantined ${basename(filePath)}: ${reason} → ${basename(bad)}`);
  return bad;
}

export function ingestMarker(filePath: string): IngestResult {
  const name = basename(filePath);
  const filenameId = parseMarkerFilename(name);
  if (filenameId === null) {
    return {
      kind: "malformed",
      quarantined: quarantine(filePath, "filename pattern mismatch"),
      reason: "filename pattern mismatch",
    };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(filePath, "utf-8"));
  } catch (e) {
    const reason = e instanceof Error ? e.message : "JSON parse error";
    return { kind: "malformed", quarantined: quarantine(filePath, reason), reason };
  }

  const parsed = parseMarkerPayload(raw);
  if (!parsed.ok) {
    return {
      kind: "malformed",
      quarantined: quarantine(filePath, parsed.reason),
      reason: parsed.reason,
    };
  }

  if (parsed.payload.audit_id !== filenameId) {
    return {
      kind: "id_mismatch",
      filename_id: filenameId,
      payload_id: parsed.payload.audit_id,
      quarantined: quarantine(
        filePath,
        `filename audit_id=${filenameId} != payload audit_id=${parsed.payload.audit_id}`,
      ),
    };
  }

  const existing = db
    .query<{ state: string }, import("bun:sqlite").SQLQueryBindings[]>(
      "SELECT state FROM update_audit WHERE id = ?",
    )
    .get(parsed.payload.audit_id);
  if (!existing) {
    return {
      kind: "unknown_audit",
      audit_id: parsed.payload.audit_id,
      quarantined: quarantine(filePath, `no update_audit row for id=${parsed.payload.audit_id}`),
    };
  }

  const won = finalizeAudit(parsed.payload.audit_id, parsed.payload.state, {
    error_log: parsed.payload.error_log ?? null,
    rollback_error: parsed.payload.rollback_error ?? null,
  });

  if (!won) {
    try {
      unlinkSync(filePath);
    } catch (e) {
      writeWarn(
        `[update-marker] failed to unlink stale ${basename(filePath)}:`,
        e instanceof Error ? e.message : e,
      );
    }
    return { kind: "stale_or_duplicate", audit_id: parsed.payload.audit_id };
  }

  try {
    unlinkSync(filePath);
  } catch (e) {
    writeWarn(
      `[update-marker] failed to unlink ${basename(filePath)} after ingest:`,
      e instanceof Error ? e.message : e,
    );
  }

  const swept = sweepArtifactsForAudit(dirname(filePath), parsed.payload.audit_id, true);
  if (swept.length > 0) {
    writeLog(
      `[update-artifacts] swept ${swept.length} artifact(s) for audit_id=${parsed.payload.audit_id}`,
    );
  }

  let drainCleared = false;
  if (parsed.payload.state === "success") {
    try {
      disableDrain();
      drainCleared = true;
      writeLog(`[update-marker] success for audit_id=${parsed.payload.audit_id}; cleared drain`);
    } catch (e) {
      writeWarn(
        `[update-marker] failed to clear drain after success:`,
        e instanceof Error ? e.message : e,
      );
    }
  }

  return {
    kind: "ingested",
    audit_id: parsed.payload.audit_id,
    state: parsed.payload.state,
    drain_cleared: drainCleared,
  };
}

export function listMarkerFiles(dir: string): string[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names.filter((n) => parseMarkerFilename(n) !== null).map((n) => join(dir, n));
}

export function ingestAllMarkers(dir: string): IngestResult[] {
  const results: IngestResult[] = [];
  for (const path of listMarkerFiles(dir)) {
    try {
      results.push(ingestMarker(path));
    } catch (e) {
      writeWarn(
        `[update-marker] failed to ingest ${basename(path)}:`,
        e instanceof Error ? e.message : e,
      );
    }
  }
  return results;
}

export function defaultMarkerDir(): string {
  const dbPath = process.env.MOOR_DB_PATH ?? join(import.meta.dir, "..", "..", "data", "moor.db");
  if (dbPath === ":memory:") return "";
  return dirname(dbPath);
}

const FAST_POLL_MS = 5_000;
const SLOW_POLL_MS = 30_000;
const FAST_POLL_CYCLES = 24;

let pollHandle: ReturnType<typeof setInterval> | null = null;
let pollPhase: "fast" | "slow" = "fast";
let pollTickCount = 0;

export async function runScheduledIngest(
  dir: string = defaultMarkerDir(),
  inspect: Inspector = realInspect,
): Promise<IngestResult[]> {
  if (dir === "") return [];
  try {
    const results = ingestAllMarkers(dir);
    const swept = await sweepStaleInProgress(async (id) => {
      const result = await inspect(`moor-respawner-${id}`);
      if (result.ok ? result.state.Running : result.kind !== "missing") return false;
      const marker = `${MARKER_PREFIX}${id}${MARKER_SUFFIX}`;
      if (!readdirSync(dir).includes(marker)) return true;
      results.push(ingestMarker(join(dir, marker)));
      return false;
    });
    for (const id of swept) {
      writeWarn(
        `[update-audit] no running respawner or result for stale audit ${id}, marked crashed`,
      );
      sweepArtifactsForAudit(dir, id, true);
    }
    if (results.length > 0) {
      writeLog(
        `[update-marker] ingested ${results.length} marker(s); kinds: ${results.map((r) => r.kind).join(",")}`,
      );
    }
    return results;
  } catch (e) {
    writeError("[update-marker] ingest cycle failed:", e instanceof Error ? e.message : e);
    return [];
  }
}

export function startMarkerPoller(): void {
  pollPhase = "fast";
  pollTickCount = 0;
  const fastTick = () => {
    void runScheduledIngest();
    pollTickCount++;
    if (pollPhase === "fast" && pollTickCount >= FAST_POLL_CYCLES) {
      if (pollHandle !== null) clearInterval(pollHandle);
      pollPhase = "slow";
      pollHandle = setInterval(() => void runScheduledIngest(), SLOW_POLL_MS);
      writeLog(`[update-marker] switched to slow poll (${SLOW_POLL_MS / 1000}s)`);
    }
  };
  pollHandle = setInterval(fastTick, FAST_POLL_MS);
  writeLog(
    `[update-marker] poll started: fast ${FAST_POLL_MS / 1000}s for ${(FAST_POLL_CYCLES * FAST_POLL_MS) / 1000}s, then slow ${SLOW_POLL_MS / 1000}s`,
  );
}

export function stopMarkerPoller(): void {
  if (pollHandle !== null) {
    clearInterval(pollHandle);
    pollHandle = null;
  }
  pollPhase = "fast";
  pollTickCount = 0;
}
