import db, { requireRow } from "./db";
import { TailBuffer } from "./output-cap";

const FLUSH_INTERVAL_MS = 1000;
const ENC = new TextEncoder();

export type CancelResult = "cancelled" | "already_finished" | "not_cancellable" | "not_active";

export class BuildRun {
  readonly id: number;
  readonly abort = new AbortController();
  private readonly stdout = new TailBuffer();
  private readonly stderr = new TailBuffer();
  private dirty = false;
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private finalized = false;
  private cancellable = true;
  private readonly startedAtMs: number;

  constructor(public readonly projectId: number) {
    this.startedAtMs = Date.now();
    const row = requireRow(
      db
        .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
          `INSERT INTO runs (project_id, cron_id, started_at, started_at_ms,
                           stdout, stderr, stdout_total_bytes, stderr_total_bytes)
         VALUES (?, NULL, datetime('now'), ?, '', '', 0, 0)
         RETURNING id`,
        )
        .get(projectId, this.startedAtMs),
    );
    this.id = row.id;
    activeBuildRuns.set(this.id, this);

    this.flushTimer = setInterval(() => this.flushIfDirty(), FLUSH_INTERVAL_MS);
  }

  appendStdout(text: string): void {
    if (this.finalized) return;
    this.stdout.appendBytes(ENC.encode(text));
    this.dirty = true;
  }

  appendStderr(text: string): void {
    if (this.finalized) return;
    this.stderr.appendBytes(ENC.encode(text));
    this.dirty = true;
  }

  markStreamingDone(): void {
    this.cancellable = false;
  }

  private flushIfDirty(): void {
    if (!this.dirty || this.finalized) return;
    db.query(
      `UPDATE runs SET stdout = ?, stderr = ?,
                       stdout_total_bytes = ?, stderr_total_bytes = ?
       WHERE id = ?`,
    ).run(
      this.stdout.tail,
      this.stderr.tail,
      this.stdout.totalBytes,
      this.stderr.totalBytes,
      this.id,
    );
    this.dirty = false;
  }

  finalize(exitCode: number): void {
    if (this.finalized) return;
    this.finalized = true;
    if (this.flushTimer !== null) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    activeBuildRuns.delete(this.id);
    const finishedAtMs = Date.now();
    db.query(
      `UPDATE runs SET stdout = ?, stderr = ?,
                       stdout_total_bytes = ?, stderr_total_bytes = ?,
                       exit_code = ?,
                       finished_at = datetime('now'),
                       finished_at_ms = ?,
                       duration_ms = ?
       WHERE id = ? AND finished_at IS NULL`,
    ).run(
      this.stdout.tail,
      this.stderr.tail,
      this.stdout.totalBytes,
      this.stderr.totalBytes,
      exitCode,
      finishedAtMs,
      finishedAtMs - this.startedAtMs,
      this.id,
    );
  }

  cancel(): CancelResult {
    return this.interrupt("[cancelled by user]");
  }

  interrupt(reason: string): CancelResult {
    if (this.finalized) return "already_finished";
    if (!this.cancellable) return "not_cancellable";
    this.appendStderr(`${reason}\n`);
    this.abort.abort();

    this.finalize(130);
    return "cancelled";
  }
}

export function interruptActiveBuildRuns(reason: string): number[] {
  const interruptedProjectIds: number[] = [];
  for (const run of activeBuildRuns.values()) {
    if (run.interrupt(reason) === "cancelled") {
      interruptedProjectIds.push(run.projectId);
    }
  }
  return interruptedProjectIds;
}

export const activeBuildRuns: Map<number, BuildRun> = new Map();
