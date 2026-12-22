import { apiGet, findProject } from "./client";
import { type CommandOutput, isRecord, requestJson, writeError } from "./protocol";

export type ProjectRecord = Record<string, unknown> & { id: number; name: string };

export function isProjectRecord(value: unknown): value is ProjectRecord {
  return (
    isRecord(value) &&
    typeof value.id === "number" &&
    Number.isSafeInteger(value.id) &&
    value.id > 0 &&
    typeof value.name === "string" &&
    value.name.trim().length > 0
  );
}

export async function requestProjects(
  json: boolean,
  output: CommandOutput,
): Promise<{ ok: true; value: ProjectRecord[] } | { ok: false }> {
  const result = await requestJson(
    () => apiGet("/api/projects"),
    json,
    "Failed to list projects",
    output,
  );
  if (!result.ok) return result;
  const value = result.value;
  if (!Array.isArray(value)) return invalidProjects(json, output);
  const projects: ProjectRecord[] = [];
  for (const project of value) {
    if (!isProjectRecord(project)) return invalidProjects(json, output);
    projects.push(project);
  }
  return { ok: true, value: projects };
}

export async function resolveProject(
  selector: string,
  json: boolean,
  output: CommandOutput,
): Promise<ProjectRecord | undefined> {
  const projects = await requestProjects(json, output);
  if (!projects.ok) return;
  const project = findProject(projects.value, selector);
  if (!project) writeError(output, `Project "${selector}" not found`, json);
  return project;
}

function invalidProjects(json: boolean, output: CommandOutput): { ok: false } {
  writeError(output, "Invalid project response", json);
  return { ok: false };
}
