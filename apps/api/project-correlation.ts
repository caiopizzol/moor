import db from "./db";
import { LABEL_PROJECT_ID } from "./docker";

export function resolveProjectId(
  containerId: string | null,
  labels?: Record<string, string> | null,
): number | null {
  const labeled = labels?.[LABEL_PROJECT_ID];
  if (labeled !== undefined) {
    const id = Number(labeled);
    if (Number.isInteger(id) && id > 0) {
      const row = db
        .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
          "SELECT id FROM projects WHERE id = ?",
        )
        .get(id);
      if (row) return row.id;
    }
  }
  if (containerId) {
    const row = db
      .query<
        {
          id: number;
        },
        import("bun:sqlite").SQLQueryBindings[]
      >("SELECT id FROM projects WHERE container_id = ?")
      .get(containerId);
    if (row) return row.id;
  }
  return null;
}
