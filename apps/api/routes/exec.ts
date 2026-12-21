import { writeLog } from "../log";
import db from "../db";
import { requireNotDraining } from "../drain";
import {
  EXEC_ASYNC_TIMEOUT_DEFAULT_MS,
  EXEC_ASYNC_TIMEOUT_MAX_MS,
  EXEC_ASYNC_TIMEOUT_MIN_MS,
  getRunStatus,
  startAsyncExec,
  stopAsyncExec,
} from "../exec-async";
import { errorResponse, readJsonObject } from "../http";
import { liveRequireErrorResponse, requireLiveContainer } from "../status-reconciler";

type Project = { id: number; container_id: string | null; status: string };

export async function handleExec(req: Request, url: URL): Promise<Response | null> {
  const startMatch = url.pathname.match(/^\/api\/projects\/(\d+)\/exec\/async$/);
  if (startMatch && req.method === "POST") {
    const drained = requireNotDraining();
    if (drained) return drained;

    const projectId = Number(startMatch[1]);
    const project = db
      .query<Project, import("bun:sqlite").SQLQueryBindings[]>(
        "SELECT id, container_id, status FROM projects WHERE id = ?",
      )
      .get(projectId);
    if (!project) return errorResponse("Project not found", 404);

    const parsed = await readJsonObject(req);
    if (!parsed.ok) return parsed.response;
    const body = parsed.value;
    if (typeof body.command !== "string" || !body.command.trim()) {
      return errorResponse("command must be a non-empty string", 400);
    }

    let timeoutMs = EXEC_ASYNC_TIMEOUT_DEFAULT_MS;
    if (body.timeout_ms !== undefined) {
      if (
        typeof body.timeout_ms !== "number" ||
        !Number.isInteger(body.timeout_ms) ||
        body.timeout_ms < EXEC_ASYNC_TIMEOUT_MIN_MS ||
        body.timeout_ms > EXEC_ASYNC_TIMEOUT_MAX_MS
      ) {
        return errorResponse(
          `timeout_ms must be an integer between ${EXEC_ASYNC_TIMEOUT_MIN_MS} and ${EXEC_ASYNC_TIMEOUT_MAX_MS}`,
          400,
        );
      }
      timeoutMs = body.timeout_ms;
    }

    const live = await requireLiveContainer(project);
    const errorRes = liveRequireErrorResponse(live);
    if (errorRes) return errorRes;

    writeLog(
      `[exec-async] start project=${projectId} command="${body.command}" timeout_ms=${timeoutMs}`,
    );
    if (!project.container_id) return errorResponse("Container is not available", 409);
    const { runId } = startAsyncExec({
      projectId,
      containerId: project.container_id,
      command: body.command,
      timeoutMs,
    });
    return Response.json({ run_id: runId }, { status: 201 });
  }

  const statusMatch = url.pathname.match(/^\/api\/exec\/(\d+)$/);
  if (statusMatch && req.method === "GET") {
    const runId = Number(statusMatch[1]);
    const status = getRunStatus(runId);
    if (!status) return errorResponse("Run not found", 404);
    return Response.json(status);
  }

  const stopMatch = url.pathname.match(/^\/api\/exec\/(\d+)\/stop$/);
  if (stopMatch && req.method === "POST") {
    const runId = Number(stopMatch[1]);
    const result = await stopAsyncExec(runId);
    if (result.state === "not_found") return Response.json(result, { status: 404 });
    if (result.state === "not_running") return Response.json(result, { status: 409 });
    return Response.json(result);
  }

  return null;
}
