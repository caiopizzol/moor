import { runKind } from "../../../contract/src/index";
import { apiGet, apiPost, findProject } from "../client";
import { requestProjects } from "../project-response";
import { type CommandOutput, defaultCommandOutput, requestJson, writeError } from "../protocol";

export const RUN_USAGE = `Usage:
  moor run list <project> [--page N] [--json]
  moor run get <id> [--tail-bytes N] [--json]
  moor run stop <id> [--json]

List returns 20 deploy and cron run summaries per page without output bodies (default page 1).
Get returns metadata and the last 8192 bytes per stream (0–65536 with --tail-bytes).
Output may already be truncated on the server; total byte counts are preserved.
List/get exit 0 means retrieval succeeded, even when the recorded run failed.
Stop attempts deploy/cron cancellation once; use run IDs, never job IDs.
Stop exits 0 only for a successful cancellation outcome; inspect result/message.
Incomplete cancellation may leave processes running. Do not retry blindly.
HTTP errors go to stderr; HTTP-success outcomes go to stdout. --json emits one document.`;

type RunSummary = Record<string, unknown> & {
  id: number;
  kind?: unknown;
  cron_id?: unknown;
  cron_name?: unknown;
  exit_code: number | null;
  started_at: string;
  finished_at: string | null;
  stdout_bytes: number;
  stderr_bytes: number;
};
type RunRecord = Record<string, unknown> & {
  id: number;
  stdout: string | null;
  stderr: string | null;
  stdout_total_bytes?: number | null;
  stderr_total_bytes?: number | null;
};
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function hasValidRunId(value: Record<string, unknown>): boolean {
  return Number.isSafeInteger(value.id) && Number(value.id) > 0;
}
function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function isRunSummary(value: unknown): value is RunSummary {
  return (
    isRecord(value) &&
    hasValidRunId(value) &&
    (value.exit_code === null || Number.isSafeInteger(value.exit_code)) &&
    typeof value.started_at === "string" &&
    (value.finished_at === null || typeof value.finished_at === "string") &&
    isNonNegativeSafeInteger(value.stdout_bytes) &&
    isNonNegativeSafeInteger(value.stderr_bytes)
  );
}
function isRun(value: unknown): value is RunRecord {
  return (
    isRecord(value) &&
    hasValidRunId(value) &&
    (value.stdout === null || typeof value.stdout === "string") &&
    (value.stderr === null || typeof value.stderr === "string") &&
    (value.stdout_total_bytes === undefined ||
      value.stdout_total_bytes === null ||
      isNonNegativeSafeInteger(value.stdout_total_bytes)) &&
    (value.stderr_total_bytes === undefined ||
      value.stderr_total_bytes === null ||
      isNonNegativeSafeInteger(value.stderr_total_bytes))
  );
}

function tail(value: string, cap: number): string {
  const bytes = new TextEncoder().encode(value);
  let start = Math.max(0, bytes.length - cap);
  while (((bytes[start] ?? 0) & 0xc0) === 0x80) start++;
  return new TextDecoder().decode(bytes.subarray(start));
}

export async function runCommand(
  args: string[],
  output: CommandOutput = defaultCommandOutput,
): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    output.stdout(`${RUN_USAGE}\n`);
    return 0;
  }
  const json = args.includes("--json");
  const fail = (message: string) => {
    writeError(output, message, json);
    return 1;
  };
  const action = args[0];
  if (action !== "list" && action !== "get" && action !== "stop")
    return fail("Expected run list, run get, or run stop");
  const option = action === "list" ? "--page" : "--tail-bytes";
  let amount = action === "list" ? 1 : 8192;
  let selector: string | undefined;
  let seenOption = false;
  for (let index = 1; index < args.length; index++) {
    const arg = args[index];
    if (arg === undefined || arg === "--json") continue;
    if (action !== "stop" && arg === option) {
      if (seenOption) return fail(`Duplicate option: ${option}`);
      seenOption = true;
      const value = args[++index];
      if (value === undefined || value.startsWith("--")) return fail(`${option} requires a value`);
      amount = Number(value);
      if (
        !/^\d+$/.test(value) ||
        !Number.isSafeInteger(amount) ||
        amount < (action === "list" ? 1 : 0) ||
        amount > (action === "list" ? Math.floor(Number.MAX_SAFE_INTEGER / 20) : 65536)
      ) {
        return fail(
          action === "list"
            ? "--page must be a positive safe page number"
            : "--tail-bytes must be an integer from 0 to 65536",
        );
      }
    } else if (arg.startsWith("-")) return fail(`Unknown option: ${arg}`);
    else if (selector !== undefined) return fail(`Unexpected argument: ${arg}`);
    else selector = arg;
  }
  if (!selector) return fail(action === "list" ? "Project is required" : "Run ID is required");
  let path: string;
  if (action === "list") {
    const projects = await requestProjects(json, output);
    if (!projects.ok) return 1;
    const project = findProject(projects.value, selector);
    if (!project) return fail(`Project "${selector}" not found`);
    path = `/api/projects/${project.id}/runs?include_output=false&page=${amount}`;
  } else {
    const id = Number(selector);
    if (!/^\d+$/.test(selector) || !Number.isSafeInteger(id) || id <= 0)
      return fail("Run ID must be a positive safe integer");
    path = `/api/runs/${id}`;
  }
  const response = await requestJson(
    () => (action === "stop" ? apiPost(`${path}/stop`, {}) : apiGet(path)),
    json,
    action === "stop" ? "Failed to stop run" : "Failed to get runs",
    output,
  );
  if (!response.ok) return 1;
  const value = response.value;
  if (action === "stop") {
    if (
      !isRecord(value) ||
      typeof value.ok !== "boolean" ||
      typeof value.result !== "string" ||
      !value.result.trim()
    )
      return fail(
        "Invalid run stop response; cancellation outcome is unknown, do not retry blindly",
      );
    output.stdout(`${JSON.stringify(value, null, json ? undefined : 2)}\n`);
    return value.ok ? 0 : 1;
  }
  if (action === "list") {
    if (
      !isRecord(value) ||
      !Array.isArray(value.runs) ||
      !value.runs.every(isRunSummary) ||
      !Number.isSafeInteger(value.total) ||
      Number(value.total) < 0
    )
      return fail("Invalid run list response");
    if (json) output.stdout(`${JSON.stringify(value)}\n`);
    else {
      output.stdout(
        `${value.runs.length} run(s) on page ${String(amount)}, ${String(value.total)} total\n`,
      );
      for (const run of value.runs)
        output.stdout(
          `id=${run.id} ${runKind(run)} exit=${formatDisplayValue(run.exit_code)} started=${formatDisplayValue(run.started_at)} finished=${formatDisplayValue(run.finished_at)}\n`,
        );
    }
  } else {
    if (
      !isRun(value) ||
      !(value.stdout === null || typeof value.stdout === "string") ||
      !(value.stderr === null || typeof value.stderr === "string")
    )
      return fail("Invalid run response");
    const result = { ...value };
    for (const stream of ["stdout", "stderr"] as const) {
      const stored = value[stream];
      const size = new TextEncoder().encode(stored ?? "").length;
      const total = value[`${stream}_total_bytes`];
      result[`${stream}_total_bytes`] = total ?? size;
      result[stream] = stored === null ? null : tail(stored, amount);
      result[`${stream}_truncated`] =
        size > new TextEncoder().encode(result[stream] ?? "").length ||
        (typeof total === "number" && total > size);
    }
    output.stdout(`${JSON.stringify(result, null, json ? undefined : 2)}\n`);
  }
  return 0;
}

function formatDisplayValue(value: unknown): string {
  if (value === null || value === undefined) return "-";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return `${value}`;
  }
  return JSON.stringify(value);
}
