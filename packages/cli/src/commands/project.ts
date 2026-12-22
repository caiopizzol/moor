import { currentProjectStatus, serverAddresses } from "../../../contract/src/index";
import { findProject } from "../client";
import { type ProjectRecord, requestProjects } from "../project-response";
import { type CommandOutput, defaultCommandOutput, writeError } from "../protocol";

export const PROJECT_USAGE = `Usage:
  moor project list [--json]
  moor project get <name|id> [--json]
  moor project deploy <name> [options]`;

type ProjectOutput = CommandOutput;

const defaultOutput: ProjectOutput = defaultCommandOutput;

export async function projectListCommand(
  args: string[],
  output: ProjectOutput = defaultOutput,
): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    output.stdout("Usage: moor project list [--json]\n");
    return 0;
  }

  const parsed = parseJsonArgs(args);
  if (parsed.error) return argumentError(parsed.error, parsed.json, output);

  const result = await requestProjects(parsed.json, output);
  if (!result.ok) return 1;

  if (parsed.json) {
    output.stdout(`${JSON.stringify(result.value)}\n`);
    return 0;
  }
  const table = renderProjectTable(result.value);
  if (table === undefined) {
    writeError(output, "Invalid project response", parsed.json);
    return 1;
  }
  output.stdout(table);
  return 0;
}

export async function projectGetCommand(
  args: string[],
  output: ProjectOutput = defaultOutput,
): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    output.stdout("Usage: moor project get <name|id> [--json]\n");
    return 0;
  }

  const parsed = parseProjectGetArgs(args);
  if (!parsed.project)
    return argumentError(parsed.error ?? "Project is required", parsed.json, output);

  const result = await requestProjects(parsed.json, output);
  if (!result.ok) return 1;
  const project = findProject(result.value, parsed.project);
  if (!project) {
    writeError(output, `Project "${parsed.project}" not found`, parsed.json);
    return 1;
  }

  output.stdout(`${JSON.stringify(project, null, parsed.json ? undefined : 2)}\n`);
  return 0;
}

function parseJsonArgs(args: string[]): { json: boolean; error?: string } {
  const json = args.includes("--json");
  const unknown = args.find((arg) => arg !== "--json");
  return unknown ? { json, error: `Unknown option: ${unknown}` } : { json };
}

function parseProjectGetArgs(args: string[]): {
  project?: string;
  json: boolean;
  error?: string;
} {
  const json = args.includes("--json");
  const positional = args.filter((arg) => arg !== "--json");
  const option = positional.find((arg) => arg.startsWith("-"));
  if (option) return { json, error: `Unknown option: ${option}` };
  if (positional.length === 0) return { json, error: "Project is required" };
  if (positional.length > 1) return { json, error: `Unexpected argument: ${positional[1]}` };
  return { project: positional[0], json };
}

function argumentError(message: string, json: boolean, output: ProjectOutput): number {
  writeError(output, message, json);
  return 1;
}

type ProjectTableRow = {
  name: string;
  status: string;
  source: string;
  address: string;
  domain: string;
};

function optionalText(value: unknown): string | undefined | false {
  if (value === undefined || value === null || value === "") return undefined;
  return typeof value === "string" ? value : false;
}

function projectTableRow(project: ProjectRecord): ProjectTableRow | undefined {
  const dockerImage = optionalText(project.docker_image);
  const githubUrl = optionalText(project.github_url);
  const domain = optionalText(project.domain);
  const liveStatus = optionalText(project.live_status);
  if (
    typeof project.status !== "string" ||
    dockerImage === false ||
    githubUrl === false ||
    domain === false ||
    liveStatus === false
  ) {
    return undefined;
  }
  return {
    name: project.name,
    status: currentProjectStatus({ status: project.status, live_status: liveStatus }),
    source: dockerImage ?? githubUrl ?? "-",
    address: serverAddresses(project.ports).join(",") || "-",
    domain: domain ?? "-",
  };
}

function renderProjectTable(projects: ProjectRecord[]): string | undefined {
  if (projects.length === 0) return "No projects found.\n";

  const rows: ProjectTableRow[] = [];
  for (const project of projects) {
    const row = projectTableRow(project);
    if (!row) return undefined;
    rows.push(row);
  }
  const nameWidth = Math.max(4, ...rows.map((row) => row.name.length));
  const statusWidth = Math.max(6, ...rows.map((row) => row.status.length));
  const sourceWidth = Math.max(6, ...rows.map((row) => row.source.length));
  const addressWidth = Math.max(14, ...rows.map((row) => row.address.length));
  const domainWidth = Math.max(6, ...rows.map((row) => row.domain.length));
  const header = [
    "NAME".padEnd(nameWidth),
    "STATUS".padEnd(statusWidth),
    "SOURCE".padEnd(sourceWidth),
    "SERVER ADDRESS".padEnd(addressWidth),
    "DOMAIN".padEnd(domainWidth),
  ].join("  ");
  const lines = rows.map((row) =>
    [
      row.name.padEnd(nameWidth),
      row.status.padEnd(statusWidth),
      row.source.padEnd(sourceWidth),
      row.address.padEnd(addressWidth),
      row.domain.padEnd(domainWidth),
    ].join("  "),
  );
  return `${[header, "-".repeat(header.length), ...lines].join("\n")}\n`;
}
