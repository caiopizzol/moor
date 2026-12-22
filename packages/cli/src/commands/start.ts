import { apiPost, findProject } from "../client";
import { parseProjectArguments } from "../project-arguments";
import { requestProjects } from "../project-response";
import {
  type CommandOutput,
  defaultCommandOutput,
  isRecord,
  requestJson,
  writeError,
} from "../protocol";

const USAGE = `Usage: moor start <project> [--json]

Starts a stopped app from its existing image. An app that is already running is left alone;
use "moor restart" to apply changed settings to it.`;

export async function startCommand(
  args: string[],
  output: CommandOutput = defaultCommandOutput,
): Promise<number> {
  const parsed = parseProjectArguments(args, USAGE, output);
  if (typeof parsed === "number") return parsed;
  const { selector, json } = parsed;
  const projects = await requestProjects(json, output);
  if (!projects.ok) return 1;
  const project = findProject(projects.value, selector);
  if (!project) {
    writeError(output, `Project "${selector}" not found`, json);
    return 1;
  }
  const result = await requestJson(
    () => apiPost(`/api/projects/${project.id}/start`),
    json,
    "Failed to start",
    output,
  );
  if (!result.ok) return 1;
  const alreadyRunning = isRecord(result.value) && result.value.already_running === true;
  output.stdout(
    json
      ? `${JSON.stringify(result.value)}\n`
      : `${project.name} ${alreadyRunning ? "is already running" : "started"}.\n`,
  );
  return 0;
}
