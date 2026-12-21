import { writeWarn } from "./log";
import { readdirSync, unlinkSync } from "node:fs";
import { basename, join } from "node:path";
import db from "./db";

const ARTIFACT_KINDS = ["context", "override", "rollback"] as const;
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

type Spec = { kind: ArtifactKind; prefix: string; suffix: string };
const SPECS: readonly Spec[] = [
  { kind: "context", prefix: ".update-context-", suffix: ".json" },
  { kind: "override", prefix: ".update-override-", suffix: ".yml" },
  { kind: "rollback", prefix: ".update-rollback-", suffix: ".yml" },
];

const AUDIT_ID_PATTERN = /^[1-9]\d*$/;

export function parseArtifactFilename(
  name: string,
): { kind: ArtifactKind; audit_id: number } | null {
  for (const spec of SPECS) {
    if (!name.startsWith(spec.prefix) || !name.endsWith(spec.suffix)) continue;
    const middle = name.slice(spec.prefix.length, -spec.suffix.length);
    if (!AUDIT_ID_PATTERN.test(middle)) return null;
    return { kind: spec.kind, audit_id: Number(middle) };
  }
  return null;
}

export function artifactFilename(kind: ArtifactKind, auditId: number): string {
  const spec = SPECS.find((s) => s.kind === kind);
  if (!spec) throw new Error(`unknown artifact kind: ${kind}`);
  return `${spec.prefix}${auditId}${spec.suffix}`;
}

const TERMINAL_STATES = new Set(["success", "failed", "rolled_back", "rollback_failed", "crashed"]);

export type SweepResult = {
  deleted: string[];
  skipped_in_progress: number[];
  skipped_unknown_audit: number[];
};

export function sweepArtifactsForAudit(
  dir: string,
  auditId: number,
  isTerminal: boolean,
): string[] {
  if (!isTerminal) return [];
  const deleted: string[] = [];
  for (const spec of SPECS) {
    const path = join(dir, `${spec.prefix}${auditId}${spec.suffix}`);
    try {
      unlinkSync(path);
      deleted.push(path);
    } catch {}
  }
  return deleted;
}

export function sweepAllArtifacts(dir: string): SweepResult {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return { deleted: [], skipped_in_progress: [], skipped_unknown_audit: [] };
  }

  const deleted: string[] = [];
  const skippedInProgress = new Set<number>();
  const skippedUnknownAudit = new Set<number>();

  type AuditRow = { id: number; state: string };
  const ids = new Set<number>();
  const parsed = names
    .map((n) => ({ n, m: parseArtifactFilename(n) }))
    .filter((x): x is { n: string; m: { kind: ArtifactKind; audit_id: number } } => x.m !== null);
  for (const p of parsed) ids.add(p.m.audit_id);
  if (ids.size === 0) {
    return { deleted: [], skipped_in_progress: [], skipped_unknown_audit: [] };
  }
  const placeholders = Array.from(ids, () => "?").join(",");
  const stateById = new Map<number, string>();
  for (const row of db
    .query<AuditRow, import("bun:sqlite").SQLQueryBindings[]>(
      `SELECT id, state FROM update_audit WHERE id IN (${placeholders})`,
    )
    .all(...ids)) {
    stateById.set(row.id, row.state);
  }

  for (const { n, m } of parsed) {
    const state = stateById.get(m.audit_id);
    if (state === undefined) {
      skippedUnknownAudit.add(m.audit_id);
      continue;
    }
    if (!TERMINAL_STATES.has(state)) {
      skippedInProgress.add(m.audit_id);
      continue;
    }
    const path = join(dir, n);
    try {
      unlinkSync(path);
      deleted.push(path);
    } catch (e) {
      writeWarn(
        `[update-artifacts] failed to unlink ${basename(path)}:`,
        e instanceof Error ? e.message : e,
      );
    }
  }

  return {
    deleted,
    skipped_in_progress: [...skippedInProgress].sort((a, b) => a - b),
    skipped_unknown_audit: [...skippedUnknownAudit].sort((a, b) => a - b),
  };
}
