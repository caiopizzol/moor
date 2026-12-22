import { writeError, writeLog } from "../log";
import db from "../db";
import {
  buildProject,
  deployProject,
  drainProjectAction,
  type Project,
  type ProjectActionResult,
  restartProject,
  startProject,
  stopProject,
} from "../deploy";
import {
  EXEC_TIMEOUT_MAX_MS,
  EXEC_TIMEOUT_MIN_MS,
  ExecTimeoutError,
  execInContainer,
  getContainerLogs,
} from "../docker";
import { requireNotDraining } from "../drain";
import { validateGithubUrl } from "../github-url";
import { errorResponse, readJsonObject } from "../http";
import {
  liveRequireErrorResponse,
  requireLiveContainer,
  setProjectLiveState,
} from "../status-reconciler";

export { buildErrorEvents, buildErrorResponse } from "../deploy";

export async function handleDocker(req: Request, url: URL): Promise<Response | null> {
  const match = url.pathname.match(
    /^\/api\/projects\/(\d+)\/(build|start|stop|restart|run|logs|exec)$/,
  );
  if (!match) return null;

  const id = Number(match[1]);
  const action = match[2];
  writeLog(`[docker] ${req.method} /api/projects/${id}/${action}`);

  const project = db
    .query<Project, import("bun:sqlite").SQLQueryBindings[]>("SELECT * FROM projects WHERE id = ?")
    .get(id);
  if (!project) {
    writeLog(`[docker] project ${id} not found`);
    return errorResponse("Not found", 404);
  }
  writeLog(
    `[docker] project: name=${project.name} status=${project.status} image=${project.image_tag} container=${project.container_id}`,
  );

  if (action === "build" && req.method === "POST") return handleBuild(project);
  if (action === "start" && req.method === "POST") return handleStart(project);
  if (action === "stop" && req.method === "POST") return handleStop(project);
  if (action === "restart" && req.method === "POST") return handleRestart(project);
  if (action === "run" && req.method === "POST") return handleRun(req, project);
  if (action === "logs" && req.method === "GET") return handleLogs(project, url);
  if (action === "exec" && req.method === "POST") return handleExec(req, project);

  return null;
}

function projectActionResultToResponse(result: ProjectActionResult): Response {
  switch (result.kind) {
    case "response":
      return result.response;
    case "json":
      return result.status === undefined
        ? Response.json(result.body)
        : Response.json(result.body, { status: result.status });
    case "stream":
      return new Response(result.stream, {
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        },
      });
  }
}

async function handleRun(req: Request, project: Project): Promise<Response> {
  const url = new URL(req.url);
  const noCache = url.searchParams.get("nocache") === "true";
  const wait = url.searchParams.get("wait") !== "false";
  const validationResponse = validateProjectGithubUrl(project);
  if (validationResponse) return validationResponse;
  const result = await deployProject(project, { noCache });
  if (!wait && result.kind === "stream" && result.runId !== undefined) {
    drainProjectAction(result);
    return Response.json(
      { run_id: result.runId, project_id: project.id, status: "running" },
      { status: 202 },
    );
  }
  return projectActionResultToResponse(result);
}

function validateProjectGithubUrl(project: Project): Response | null {
  if (!project.github_url) return null;
  const urlError = validateGithubUrl(project.github_url);
  if (!urlError) return null;
  return errorResponse(urlError, 400);
}

function logState(liveStatus: string | null): "ok" | "restarting" | "exited" {
  if (liveStatus === "restarting") return "restarting";
  return liveStatus && liveStatus !== "running" ? "exited" : "ok";
}

export function buildLogsResponse(
  fetchResult: import("../docker").LogsFetchResult,
  liveStatus: string | null,
): { body: Record<string, unknown>; status: number } {
  if (!fetchResult.ok) {
    if (fetchResult.kind === "missing") {
      return { body: { logs: "", lastTimestamp: 0, state: "missing" }, status: 200 };
    }

    return {
      body: { logs: "", lastTimestamp: 0, state: "docker_error", error: fetchResult.message },
      status: 502,
    };
  }

  const state = logState(liveStatus);
  return {
    body: { logs: fetchResult.logs, lastTimestamp: fetchResult.lastTimestamp, state },
    status: 200,
  };
}

async function handleLogs(project: Project, url: URL): Promise<Response> {
  if (!project.container_id) {
    return Response.json({ logs: "", lastTimestamp: 0, state: "no_container" });
  }

  const sinceParam = url.searchParams.get("since");
  const tailParam = url.searchParams.get("tail");
  const opts: { since?: number; tail?: number } = {};
  if (sinceParam) opts.since = Number(sinceParam);
  if (tailParam) opts.tail = Number(tailParam);

  const result = await getContainerLogs(project.container_id, opts);

  if (!result.ok && result.kind === "missing") {
    setProjectLiveState(project.id, project.container_id, "missing", null);
  }

  const live = db
    .query<
      {
        live_status: string | null;
      },
      import("bun:sqlite").SQLQueryBindings[]
    >("SELECT live_status FROM projects WHERE id = ?")
    .get(project.id);
  const { body, status } = buildLogsResponse(result, live?.live_status ?? null);
  return Response.json(body, { status });
}

async function handleExec(req: Request, project: Project): Promise<Response> {
  const drained = requireNotDraining();
  if (drained) return drained;

  writeLog(
    `[exec] project=${project.name} container=${project.container_id} status=${project.status}`,
  );

  const parsed = await readJsonObject(req);
  if (!parsed.ok) return parsed.response;
  const body = parsed.value;
  const command = body.command;
  if (command !== undefined && command !== null && typeof command !== "string") {
    return errorResponse("command must be a string", 400);
  }
  if (!command?.trim()) {
    return errorResponse("Missing command", 400);
  }

  let timeout_ms: number | undefined;
  if (body.timeout_ms !== undefined) {
    if (
      typeof body.timeout_ms !== "number" ||
      !Number.isInteger(body.timeout_ms) ||
      body.timeout_ms < EXEC_TIMEOUT_MIN_MS ||
      body.timeout_ms > EXEC_TIMEOUT_MAX_MS
    ) {
      return errorResponse(
        `timeout_ms must be an integer between ${EXEC_TIMEOUT_MIN_MS} and ${EXEC_TIMEOUT_MAX_MS}`,
        400,
      );
    }
    timeout_ms = body.timeout_ms;
  }

  const live = await requireLiveContainer(project);
  const errorRes = liveRequireErrorResponse(live);
  if (errorRes) {
    writeLog(`[exec] rejected — ${live.ok ? "" : live.reason}`);
    return errorRes;
  }

  writeLog(`[exec] command: ${command}${timeout_ms ? ` timeout_ms=${timeout_ms}` : ""}`);
  try {
    if (!project.container_id) return errorResponse("Container is not available", 409);
    const result = await execInContainer(project.container_id, command, {
      timeout_ms,
    });
    writeLog(
      `[exec] exitCode=${result.exitCode} stdout=${result.stdout.length}chars stderr=${result.stderr.length}chars`,
    );
    return Response.json(result);
  } catch (e) {
    if (e instanceof ExecTimeoutError) {
      writeError(`[exec] TIMEOUT: ${e.message}`);
      return Response.json(
        {
          error: "timeout",
          timeout_ms: e.timeout_ms,

          killed: e.killSentTo !== null && e.liveAfterKill === 0,
          killed_pid: e.killSentTo,
          live_remaining: e.liveAfterKill,
          message: e.message,
        },
        { status: 504 },
      );
    }
    const message = e instanceof Error ? e.message : "Unknown error";
    writeError(`[exec] FAILED: ${message}`);
    return errorResponse(message, 500);
  }
}

async function handleBuild(project: Project): Promise<Response> {
  const validationResponse = validateProjectGithubUrl(project);
  if (validationResponse) return validationResponse;
  return projectActionResultToResponse(await buildProject(project));
}

async function handleStart(project: Project): Promise<Response> {
  if ((await requireLiveContainer(project)).ok) {
    return Response.json({ message: "Container is already running", already_running: true });
  }
  return projectActionResultToResponse(await startProject(project));
}

async function handleStop(project: Project): Promise<Response> {
  return projectActionResultToResponse(await stopProject(project));
}

async function handleRestart(project: Project): Promise<Response> {
  return projectActionResultToResponse(await restartProject(project));
}
