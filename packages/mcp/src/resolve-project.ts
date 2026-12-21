import { ProjectListSchema, type ProjectRecord, readJsonResponse } from "./api-schemas";
import type { ApiResponseClient } from "./tools/context";

export function findProject(
  projects: ProjectRecord[],
  selector: string,
): ProjectRecord | undefined {
  const selectorId = /^\d+$/.test(selector) ? Number(selector) : undefined;
  return (
    projects.find((p) => p.name === selector) ??
    (Number.isSafeInteger(selectorId) ? projects.find((p) => p.id === selectorId) : undefined)
  );
}

export async function resolveProjectFrom(
  api: Pick<ApiResponseClient, "get">,
  selector: string,
): Promise<ProjectRecord> {
  const res = await api.get("/api/projects");
  if (!res.ok) throw new Error(`Failed to list projects: ${res.status}`);
  const projects = await readJsonResponse(res, "/api/projects", ProjectListSchema).catch(
    (e: unknown) => {
      throw new Error(`Failed to list projects: ${e instanceof Error ? e.message : String(e)}`);
    },
  );
  const match = findProject(projects, selector);
  if (!match) throw new Error(`Project "${selector}" not found`);
  return match;
}
