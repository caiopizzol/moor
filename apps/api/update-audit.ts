import db, { requireRow } from "./db";

export const STALE_IN_PROGRESS_MS = 30 * 60_000;

export type UpdateAuditState =
  | "in_progress"
  | "success"
  | "rolled_back"
  | "rollback_failed"
  | "failed"
  | "crashed";

export type UpdateAuditRow = {
  id: number;
  started_at: string;
  started_at_ms: number;
  finished_at: string | null;
  finished_at_ms: number | null;
  duration_ms: number | null;
  state: UpdateAuditState;
  from_digest: string | null;
  to_digest: string | null;
  prev_image_id: string | null;
  backup_path: string | null;
  rollback_error: string | null;
  error_log: string | null;
};

export function insertAuditInProgress(input: {
  from_digest: string | null;
  to_digest: string | null;
  prev_image_id: string | null;
}): number {
  const nowMs = Date.now();
  const row = requireRow(
    db
      .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
        `INSERT INTO update_audit (started_at_ms, state, from_digest, to_digest, prev_image_id)
       VALUES (?, 'in_progress', ?, ?, ?) RETURNING id`,
      )
      .get(nowMs, input.from_digest, input.to_digest, input.prev_image_id),
  );
  return row.id;
}

export function setBackupPath(auditId: number, backupPath: string): void {
  db.query("UPDATE update_audit SET backup_path = ? WHERE id = ?").run(backupPath, auditId);
}

export function finalizeAudit(
  auditId: number,
  state: Exclude<UpdateAuditState, "in_progress">,
  fields: { error_log?: string | null; rollback_error?: string | null } = {},
): boolean {
  const nowMs = Date.now();
  const startedAtMs = db
    .query<
      {
        started_at_ms: number;
      },
      import("bun:sqlite").SQLQueryBindings[]
    >("SELECT started_at_ms FROM update_audit WHERE id = ?")
    .get(auditId)?.started_at_ms;
  const durationMs = startedAtMs === undefined ? null : nowMs - startedAtMs;
  const result = db
    .query(
      `UPDATE update_audit
       SET state = ?,
           finished_at = datetime('now'),
           finished_at_ms = ?,
           duration_ms = ?,
           error_log = COALESCE(?, error_log),
           rollback_error = COALESCE(?, rollback_error)
       WHERE id = ? AND state = 'in_progress'`,
    )
    .run(
      state,
      nowMs,
      durationMs,
      fields.error_log ?? null,
      fields.rollback_error ?? null,
      auditId,
    );
  return result.changes > 0;
}

export function hasInProgressAudit(): boolean {
  const row = db
    .query<{ one: number }, import("bun:sqlite").SQLQueryBindings[]>(
      "SELECT 1 as one FROM update_audit WHERE state = 'in_progress' LIMIT 1",
    )
    .get();
  return row !== null;
}

export function listAudit(limit = 20): UpdateAuditRow[] {
  return db
    .query<UpdateAuditRow, import("bun:sqlite").SQLQueryBindings[]>(
      "SELECT * FROM update_audit ORDER BY started_at_ms DESC, id DESC LIMIT ?",
    )
    .all(limit);
}

export function sweepStaleInProgress(nowMs: number = Date.now()): number[] {
  const cutoff = nowMs - STALE_IN_PROGRESS_MS;
  const rows = db
    .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
      "SELECT id FROM update_audit WHERE state = 'in_progress' AND started_at_ms < ?",
    )
    .all(cutoff);
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  db.query(
    `UPDATE update_audit
     SET state = 'crashed',
         finished_at = datetime('now'),
         finished_at_ms = ?,
         duration_ms = ? - started_at_ms,
         error_log = COALESCE(error_log, ?)
     WHERE state = 'in_progress' AND started_at_ms < ?`,
  ).run(
    nowMs,
    nowMs,
    "no respawner marker ingested within 30-min grace window; respawner crashed or never started",
    cutoff,
  );
  return ids;
}
