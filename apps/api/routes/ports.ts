import db from "../db";
import { autoDetectPorts, getProjectPorts } from "../ports";

export async function handlePorts(req: Request, url: URL): Promise<Response | null> {
  const match = url.pathname.match(/^\/api\/projects\/(\d+)\/ports$/);
  if (!match) return null;

  const projectId = Number(match[1]);

  if (req.method === "GET") {
    let rows = getProjectPorts(projectId);

    if (rows.length === 0) {
      const project = db
        .query<
          {
            image_tag: string | null;
          },
          import("bun:sqlite").SQLQueryBindings[]
        >("SELECT image_tag FROM projects WHERE id = ?")
        .get(projectId);
      if (project?.image_tag) {
        try {
          rows = await autoDetectPorts(projectId, project.image_tag);
        } catch {}
      }
    }

    return Response.json(rows);
  }

  return null;
}
