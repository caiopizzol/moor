import db, { requireRow } from "../db";
import { errorResponse, readJsonObject } from "../http";
import {
  buildDockerName,
  validateDockerName,
  validateVolumeName,
  validateVolumeTarget,
} from "../volumes";

type Project = { id: number; name: string };

type VolumeRow = {
  id: number;
  project_id: number;
  name: string;
  target: string;
  docker_name: string;
};

export async function handleVolumes(req: Request, url: URL): Promise<Response | null> {
  const projectMatch = url.pathname.match(/^\/api\/projects\/(\d+)\/volumes$/);
  if (projectMatch) {
    const projectId = Number(projectMatch[1]);
    const project = db
      .query<Project, import("bun:sqlite").SQLQueryBindings[]>(
        "SELECT id, name FROM projects WHERE id = ?",
      )
      .get(projectId);
    if (!project) return errorResponse("Project not found", 404);

    if (req.method === "GET") {
      const rows = db
        .query(
          "SELECT id, project_id, name, target, docker_name FROM project_volumes WHERE project_id = ? ORDER BY name",
        )
        .all(project.id);
      return Response.json(rows);
    }

    if (req.method === "POST") {
      const body = await readJsonObject(req);
      if (!body.ok) return body.response;
      return addProjectVolume(project, body.value);
    }

    return null;
  }

  const volumeMatch = url.pathname.match(/^\/api\/projects\/(\d+)\/volumes\/(\d+)$/);
  if (volumeMatch && req.method === "DELETE") {
    const projectId = Number(volumeMatch[1]);
    const volumeId = Number(volumeMatch[2]);
    const row = db
      .query<{ id: number; docker_name: string }, import("bun:sqlite").SQLQueryBindings[]>(
        "SELECT id, docker_name FROM project_volumes WHERE id = ? AND project_id = ?",
      )
      .get(volumeId, projectId);
    if (!row) return errorResponse("Volume not found", 404);

    db.query("DELETE FROM project_volumes WHERE id = ?").run(row.id);
    return Response.json({
      ok: true,
      docker_name: row.docker_name,
      message: `Removed mount config. Docker volume "${row.docker_name}" preserved; use 'docker volume rm ${row.docker_name}' to delete the data.`,
    });
  }

  return null;
}

export function addProjectVolume(project: Project, body: Record<string, unknown>): Response {
  const nameErr = validateVolumeName(body.name);
  if (nameErr) return errorResponse(nameErr, 400);
  const targetErr = validateVolumeTarget(body.target);
  if (targetErr) return errorResponse(targetErr, 400);
  const volName = body.name;
  const volTarget = body.target;
  if (typeof volName !== "string" || typeof volTarget !== "string") {
    return errorResponse("volume name and target are required", 400);
  }

  const dockerName = buildDockerName(project.name, volName);
  const dockerErr = validateDockerName(dockerName);
  if (dockerErr) return errorResponse(dockerErr, 400);

  try {
    const inserted = requireRow(
      db
        .query<VolumeRow, import("bun:sqlite").SQLQueryBindings[]>(
          "INSERT INTO project_volumes (project_id, name, target, docker_name) VALUES (?, ?, ?, ?) RETURNING id, project_id, name, target, docker_name",
        )
        .get(project.id, volName, volTarget, dockerName),
    );
    return Response.json(inserted, { status: 201 });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg.includes("UNIQUE")) {
      if (msg.includes("project_volumes.docker_name")) {
        return errorResponse(
          `A Docker volume named "${dockerName}" already exists for another project. Use a different volume name.`,
          409,
        );
      }
      if (msg.includes("project_volumes.name") || msg.includes("project_id, name")) {
        return errorResponse(`This project already has a volume named "${volName}"`, 409);
      }
      if (msg.includes("project_volumes.target") || msg.includes("project_id, target")) {
        return errorResponse(`This project already has a volume mounted at "${volTarget}"`, 409);
      }
      return errorResponse(`Volume conflict: ${msg}`, 409);
    }
    throw e;
  }
}

export function getProjectVolumes(
  projectId: number,
): Array<{ docker_name: string; target: string }> {
  return db
    .query<{ docker_name: string; target: string }, import("bun:sqlite").SQLQueryBindings[]>(
      "SELECT docker_name, target FROM project_volumes WHERE project_id = ?",
    )
    .all(projectId);
}

export function collectProjectVolumeDockerNames(projectId: number): string[] {
  const rows = db
    .query<{ docker_name: string }, import("bun:sqlite").SQLQueryBindings[]>(
      "SELECT docker_name FROM project_volumes WHERE project_id = ?",
    )
    .all(projectId);
  return rows.map((r) => r.docker_name);
}
