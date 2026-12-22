import db from "./db";
import { LABEL_PROJECT_ID } from "./docker";

export function resolveProjectId(labels: Record<string, string>): number | null {
  const id = Number(labels[LABEL_PROJECT_ID]);
  if (!Number.isInteger(id) || id <= 0) return null;
  const row = db
    .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
      "SELECT id FROM projects WHERE id = ?",
    )
    .get(id);
  return row?.id ?? null;
}
