import { apiGet, findProject } from "../client";
import { requestProjects } from "../project-response";
import {
  type CommandOutput,
  defaultCommandOutput,
  formatResponseError,
  isRecord,
  requestJson,
  writeError,
} from "../protocol";

const USAGE = "Usage: moor logs <project> [-f] [-n <lines>] [--json]";
const FOLLOW_INTERVAL_MS = 2000;

type LogsOutput = CommandOutput & {
  wait?: (ms: number) => Promise<void>;
};

type LogsPayload = { logs: string; lastTimestamp?: number };

type ParsedLogsArgs = {
  project?: string;
  follow: boolean;
  tail: number;
  json: boolean;
  error?: string;
};

async function defaultWait(ms: number): Promise<void> {
  await Bun.sleep(ms);
}

const defaultOutput: LogsOutput = { ...defaultCommandOutput, wait: defaultWait };

function readLogsPayload(value: unknown): LogsPayload | undefined {
  if (!isRecord(value) || typeof value.logs !== "string") return undefined;
  const lastTimestamp = value.lastTimestamp;
  if (lastTimestamp === undefined) return { logs: value.logs };
  if (typeof lastTimestamp !== "number" || !Number.isFinite(lastTimestamp) || lastTimestamp < 0) {
    return undefined;
  }
  return { logs: value.logs, lastTimestamp };
}

export function parseLogsArgs(args: string[]): ParsedLogsArgs {
  let project: string | undefined;
  let follow = false;
  let tail = 100;
  const json = args.includes("--json");

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg || arg === "--json") continue;
    if (arg === "-f" || arg === "--follow") {
      follow = true;
      continue;
    }
    if (arg === "-n" || arg === "--lines") {
      const value = args[index + 1];
      if (!value) {
        return { project, follow, tail, json, error: `${arg} requires a value` };
      }
      tail = Number(value);
      if (value.startsWith("-") && Number.isNaN(tail)) {
        return { project, follow, tail, json, error: `${arg} requires a value` };
      }
      if (!Number.isSafeInteger(tail) || tail <= 0) {
        return { project, follow, tail, json, error: `${arg} must be a positive integer` };
      }
      index += 1;
      continue;
    }
    if (arg.startsWith("-")) {
      return { project, follow, tail, json, error: `Unknown option: ${arg}` };
    }
    if (project) {
      return { project, follow, tail, json, error: `Unexpected argument: ${arg}` };
    }
    project = arg;
  }

  if (!project) return { follow, tail, json, error: "Project is required" };
  if (json && follow) {
    return { project, follow, tail, json, error: "--json cannot be used with --follow" };
  }
  return { project, follow, tail, json };
}

export async function logsCommand(
  args: string[],
  output: LogsOutput = defaultOutput,
): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    output.stdout(`${USAGE}\n`);
    return 0;
  }

  const parsed = parseLogsArgs(args);
  if (!parsed.project || parsed.error) {
    writeError(output, parsed.error ?? "Project is required", parsed.json);
    if (!parsed.json) output.stderr(`${USAGE}\n`);
    return 1;
  }

  const projects = await requestProjects(parsed.json, output);
  if (!projects.ok) return 1;
  const project = findProject(projects.value, parsed.project);
  if (!project) {
    writeError(output, `Project "${parsed.project}" not found`, parsed.json);
    return 1;
  }

  const initial = await requestJson(
    () => apiGet(`/api/projects/${project.id}/logs?tail=${parsed.tail}`),
    parsed.json,
    "Failed to get logs",
    output,
  );
  if (!initial.ok) return 1;

  if (parsed.json) {
    output.stdout(`${JSON.stringify(initial.value)}\n`);
    return 0;
  }
  const first = readLogsPayload(initial.value);
  if (!first || (parsed.follow && first.lastTimestamp === undefined)) {
    writeError(output, "Invalid logs response", parsed.json);
    return 1;
  }
  if (first.logs) output.stdout(first.logs);
  if (!parsed.follow) return 0;

  const wait = output.wait ?? defaultWait;
  process.on("SIGINT", () => process.exit(0));

  let since = first.lastTimestamp ?? 0;
  for (;;) {
    await wait(FOLLOW_INTERVAL_MS);
    let res: Response;
    try {
      res = await apiGet(`/api/projects/${project.id}/logs?since=${since}`);
    } catch {
      continue;
    }
    if (!res.ok) {
      if (res.status >= 500) continue;
      output.stderr(`${await formatResponseError(res, parsed.json, "Failed to get logs")}\n`);
      return 1;
    }
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      writeError(output, "Invalid logs response: body is not JSON", parsed.json);
      return 1;
    }
    const data = readLogsPayload(body);
    if (!data || data.lastTimestamp === undefined) {
      writeError(output, "Invalid logs response", parsed.json);
      return 1;
    }
    if (data.logs.trim()) {
      output.stdout(data.logs);
      since = data.lastTimestamp;
    }
  }
}
