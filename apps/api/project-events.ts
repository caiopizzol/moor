import db from "./db";

export type EventSource = "docker_event" | "poll" | "moor_action";

export type ProjectEventInput = {
  projectId: number | null;
  containerId: string | null;
  source: EventSource;
  action: string;
  occurredAtMs: number;
  timeNano?: number | null;

  raw?: unknown;
};

export function appendProjectEvent(e: ProjectEventInput): boolean {
  const raw =
    e.raw === undefined || e.raw === null
      ? null
      : typeof e.raw === "string"
        ? e.raw
        : JSON.stringify(e.raw);
  const res = db
    .query(
      `INSERT OR IGNORE INTO project_events
         (project_id, container_id, occurred_at_ms, time_nano, source, action, raw_json, created_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      e.projectId,
      e.containerId,
      e.occurredAtMs,
      e.timeNano ?? null,
      e.source,
      e.action,
      raw,
      Date.now(),
    );
  return res.changes > 0;
}
