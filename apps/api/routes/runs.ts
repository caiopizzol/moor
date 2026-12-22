import { activeBuildRuns } from "../build-runs";
import { stopCronRun } from "../cron";
import db, { requireRow } from "../db";
import { errorResponse } from "../http";

const PAGE_SIZE = 20;

const IS_DEPLOY = "r.cron_id IS NULL AND r.stdout_total_bytes IS NOT NULL";
const RUN_KIND = `CASE WHEN ${IS_DEPLOY} THEN 'deploy' ELSE 'cron' END AS kind`;

type RunStatus = "running" | "success" | "failed";

type RunRow = { started_at: string; finished_at: string | null; exit_code: number | null };

function deriveRunStatus(row: RunRow): RunStatus {
  if (!row.finished_at) return "running";
  return row.exit_code === 0 ? "success" : "failed";
}

function isoTime(stored: string): string {
  const sqliteUtc = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(stored);
  return sqliteUtc ? `${stored.replace(" ", "T")}Z` : stored;
}

function presentRun(row: RunRow) {
  return {
    ...row,
    started_at: isoTime(row.started_at),
    finished_at: row.finished_at === null ? null : isoTime(row.finished_at),
    status: deriveRunStatus(row),
  };
}

export async function handleRuns(
  req: Request,
  url: URL,
  stopCron = stopCronRun,
): Promise<Response | null> {
  const projectMatch = url.pathname.match(/^\/api\/projects\/(\d+)\/runs$/);
  if (projectMatch && req.method === "GET") {
    const projectId = Number(projectMatch[1]);
    const page = Number(url.searchParams.get("page") || "1");
    const offset = (page - 1) * PAGE_SIZE;

    const includeOutput = url.searchParams.get("include_output") !== "false";

    const selectList = includeOutput
      ? `r.*, ${RUN_KIND}, c.name as cron_name, c.command as cron_command`
      : `r.id, r.project_id, r.cron_id, r.started_at, r.finished_at,
         r.exit_code, r.duration_ms, ${RUN_KIND},
         length(CAST(COALESCE(r.stdout, '') AS BLOB)) AS stdout_bytes,
         length(CAST(COALESCE(r.stderr, '') AS BLOB)) AS stderr_bytes,
         COALESCE(r.stdout_total_bytes, length(CAST(COALESCE(r.stdout, '') AS BLOB))) AS stdout_total_bytes,
         COALESCE(r.stderr_total_bytes, length(CAST(COALESCE(r.stderr, '') AS BLOB))) AS stderr_total_bytes,
         c.name as cron_name, c.command as cron_command`;

    const rows = db
      .query<RunRow, import("bun:sqlite").SQLQueryBindings[]>(
        `SELECT ${selectList}
         FROM runs r
         LEFT JOIN crons c ON c.id = r.cron_id
         WHERE r.project_id = ?
         ORDER BY COALESCE(r.started_at_ms, 0) DESC, r.id DESC
         LIMIT ? OFFSET ?`,
      )
      .all(projectId, PAGE_SIZE, offset);

    const runs = rows.map(presentRun);
    const { total } = requireRow(
      db
        .query<{ total: number }, import("bun:sqlite").SQLQueryBindings[]>(
          "SELECT COUNT(*) as total FROM runs WHERE project_id = ?",
        )
        .get(projectId),
    );

    return Response.json({ runs, total });
  }

  const buildMatch = url.pathname.match(/^\/api\/projects\/(\d+)\/build-output$/);
  if (buildMatch && req.method === "GET") {
    const projectId = Number(buildMatch[1]);
    const row = db
      .query<RunRow, import("bun:sqlite").SQLQueryBindings[]>(
        `SELECT r.*, ${RUN_KIND}
         FROM runs r
         WHERE r.project_id = ? AND ${IS_DEPLOY}
         ORDER BY COALESCE(r.started_at_ms, 0) DESC, r.id DESC
         LIMIT 1`,
      )
      .get(projectId);

    if (!row) return Response.json({ output: null });
    return Response.json(presentRun(row));
  }

  const runMatch = url.pathname.match(/^\/api\/runs\/(\d+)$/);
  if (runMatch && req.method === "GET") {
    const id = Number(runMatch[1]);
    const row = db
      .query<RunRow, import("bun:sqlite").SQLQueryBindings[]>(
        `SELECT r.*, ${RUN_KIND}, c.name as cron_name, c.command as cron_command
         FROM runs r
         LEFT JOIN crons c ON c.id = r.cron_id
         WHERE r.id = ?`,
      )
      .get(id);

    if (!row) return errorResponse("Not found", 404);
    return Response.json(presentRun(row));
  }

  const stopMatch = url.pathname.match(/^\/api\/runs\/(\d+)\/stop$/);
  if (stopMatch && req.method === "POST") {
    const id = Number(stopMatch[1]);

    const stoppedCron = await stopCron(id);
    if (stoppedCron) {
      if (!stoppedCron.ok)
        return Response.json({ ...stoppedCron, result: "cron_kill_incomplete" }, { status: 409 });
      return Response.json({ ok: true, result: "cancelled_cron" });
    }

    const build = activeBuildRuns.get(id);
    if (build) {
      const result = build.cancel();
      if (result === "cancelled") {
        return Response.json({ ok: true, result: "cancelled" });
      }

      return Response.json({ ok: false, result }, { status: 409 });
    }

    const row = db
      .query<
        {
          finished_at: string | null;
        },
        import("bun:sqlite").SQLQueryBindings[]
      >("SELECT finished_at FROM runs WHERE id = ?")
      .get(id);
    if (!row) {
      return Response.json({ ok: false, result: "not_found" }, { status: 404 });
    }
    if (row.finished_at !== null) {
      return Response.json({ ok: false, result: "already_finished" }, { status: 409 });
    }

    return Response.json({ ok: false, result: "not_active" }, { status: 409 });
  }

  return null;
}
