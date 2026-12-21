import {
  buildStatsResponse,
  isStoppedPayload,
  NOT_RUNNING,
  parseDockerStatsPayload,
} from "../container-stats";
import db from "../db";
import { SOCKET as SOCKET_PATH } from "../docker";
import { errorResponse } from "../http";

export async function handleContainerStats(req: Request, url: URL): Promise<Response | null> {
  const match = url.pathname.match(/^\/api\/projects\/(\d+)\/container-stats$/);
  if (!match || req.method !== "GET") return null;
  const projectId = Number(match[1]);

  const project = db
    .query<
      {
        container_id: string | null;
      },
      import("bun:sqlite").SQLQueryBindings[]
    >("SELECT container_id FROM projects WHERE id = ?")
    .get(projectId);
  if (!project) return errorResponse("Project not found", 404);

  if (!project.container_id) {
    return Response.json(NOT_RUNNING);
  }

  try {
    const res = await fetch(
      `http://localhost/v1.44/containers/${encodeURIComponent(project.container_id)}/stats?stream=false`,
      { unix: SOCKET_PATH, signal: AbortSignal.timeout(10_000) },
    );

    if (res.status === 404) {
      return Response.json(NOT_RUNNING);
    }
    if (!res.ok) {
      return Response.json(
        { error: `docker GET /containers/.../stats -> ${res.status}` },
        { status: 502 },
      );
    }
    const payload = parseDockerStatsPayload(await res.json());
    if (!payload) {
      return Response.json(
        { error: "docker GET /containers/.../stats returned a non-object body" },
        { status: 502 },
      );
    }

    if (isStoppedPayload(payload)) {
      return Response.json(NOT_RUNNING);
    }
    return Response.json(buildStatsResponse(payload));
  } catch (e) {
    const msg = e instanceof Error ? e.message : "Unknown error";
    return Response.json({ error: msg }, { status: 500 });
  }
}
