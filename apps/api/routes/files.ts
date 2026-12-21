import {
  DEFAULT_FILE_MODE,
  type FileSpec,
  type ResolvedFile,
  resolveFiles,
  validateFileContent,
  validateFileMode,
  validateFilePath,
} from "../container-config";
import db, { requireRow } from "../db";
import { errorResponse, readJsonObject } from "../http";

type Project = { id: number; name: string };

type FileRow = {
  id: number;
  project_id: number;
  path: string;
  content: string | null;
  env_ref: string | null;
  mode: string;
};

function presentFile(row: FileRow) {
  return {
    id: row.id,
    project_id: row.project_id,
    path: row.path,
    mode: row.mode,
    source: row.env_ref ? "env" : "inline",
    env_ref: row.env_ref,
  };
}

export async function handleFiles(req: Request, url: URL): Promise<Response | null> {
  const projectMatch = url.pathname.match(/^\/api\/projects\/(\d+)\/files$/);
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
        .query<FileRow, import("bun:sqlite").SQLQueryBindings[]>(
          "SELECT id, project_id, path, content, env_ref, mode FROM project_files WHERE project_id = ? ORDER BY path",
        )
        .all(project.id);
      return Response.json(rows.map(presentFile));
    }

    if (req.method === "POST") {
      const body = await readJsonObject(req);
      if (!body.ok) return body.response;
      return setProjectFile(project.id, body.value);
    }

    return null;
  }

  const fileMatch = url.pathname.match(/^\/api\/projects\/(\d+)\/files\/(\d+)$/);
  if (fileMatch && req.method === "DELETE") {
    const projectId = Number(fileMatch[1]);
    const fileId = Number(fileMatch[2]);
    const row = db
      .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
        "SELECT id FROM project_files WHERE id = ? AND project_id = ?",
      )
      .get(fileId, projectId);
    if (!row) return errorResponse("File not found", 404);
    db.query("DELETE FROM project_files WHERE id = ?").run(row.id);
    return Response.json({ ok: true });
  }

  return null;
}

export function setProjectFile(projectId: number, body: Record<string, unknown>): Response {
  const pathErr = validateFilePath(body.path);
  if (pathErr) return errorResponse(pathErr, 400);
  const contentErr = validateFileContent(body.content, body.env_ref);
  if (contentErr) return errorResponse(contentErr, 400);
  const modeErr = validateFileMode(body.mode);
  if (modeErr) return errorResponse(modeErr, 400);

  const filePath = body.path;
  if (typeof filePath !== "string") return errorResponse("file path is required", 400);
  const mode = body.mode ?? DEFAULT_FILE_MODE;
  const content = body.content === undefined ? null : body.content;
  const envRef = body.env_ref === undefined ? null : body.env_ref;
  if (content !== null && typeof content !== "string") {
    return errorResponse("content must be a string", 400);
  }
  if (envRef !== null && typeof envRef !== "string") {
    return errorResponse("env_ref must be a string", 400);
  }
  if (typeof mode !== "string") return errorResponse("file mode must be a string", 400);

  const existing = db
    .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
      "SELECT id FROM project_files WHERE project_id = ? AND path = ?",
    )
    .get(projectId, filePath);
  const row = requireRow(
    db
      .query<FileRow, import("bun:sqlite").SQLQueryBindings[]>(
        `INSERT INTO project_files (project_id, path, content, env_ref, mode)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(project_id, path)
       DO UPDATE SET content = excluded.content, env_ref = excluded.env_ref, mode = excluded.mode
       RETURNING id, project_id, path, content, env_ref, mode`,
      )
      .get(projectId, filePath, content, envRef, mode),
  );
  return Response.json(presentFile(row), { status: existing ? 200 : 201 });
}

export function getProjectFiles(projectId: number): FileSpec[] {
  return db
    .query<FileSpec, import("bun:sqlite").SQLQueryBindings[]>(
      "SELECT id, path, content, env_ref, mode FROM project_files WHERE project_id = ?",
    )
    .all(projectId);
}

export function getResolvedProjectFiles(
  projectId: number,
  envVars: { key: string; value: string }[],
): ResolvedFile[] {
  return resolveFiles(getProjectFiles(projectId), envVars);
}
