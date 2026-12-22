import { eventLabel } from "../../../contract/src/index";
import { apiGet, findProject } from "../client";
import { requestProjects } from "../project-response";
import {
  type CommandOutput,
  defaultCommandOutput,
  isFiniteNumber,
  isRecord,
  requestJson,
  writeError,
} from "../protocol";

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const val = bytes / 1024 ** i;
  return `${val.toFixed(val < 10 ? 1 : 0)} ${units[i]}`;
}

export function parseHistoryArgs(args: string[]): {
  project?: string;
  hours: number;
  error?: string;
} {
  let project: string | undefined;
  let hours = 24;
  let seenHours = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) continue;
    if (a === "--hours" || a.startsWith("--hours=")) {
      if (seenHours) return { hours, error: "--hours may be used only once" };
      seenHours = true;
    }
    if (a === "--hours") {
      const n = Number(args[++i]);
      if (!Number.isFinite(n * 3_600_000) || n <= 0)
        return { hours, error: "--hours must be a positive number" };
      hours = n;
    } else if (a.startsWith("--hours=")) {
      const n = Number(a.slice("--hours=".length));
      if (!Number.isFinite(n * 3_600_000) || n <= 0)
        return { hours, error: "--hours must be a positive number" };
      hours = n;
    } else if (!a.startsWith("-") && project === undefined) {
      project = a;
    } else return { hours, error: `Unexpected argument: ${a}` };
  }
  if (!project) return { hours, error: "missing project" };
  return { project, hours };
}

const USAGE = "Usage: moor history <project> [--hours N] [--json]";

export async function historyCommand(
  args: string[],
  output: CommandOutput = defaultCommandOutput,
): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    output.stdout(`${USAGE}\n`);
    return 0;
  }
  const json = args.includes("--json");
  const parsed = parseHistoryArgs(args.filter((arg) => arg !== "--json"));
  if (parsed.error || !parsed.project) {
    writeError(output, parsed.error ?? "Project is required", json);
    return 1;
  }
  const projects = await requestProjects(json, output);
  if (!projects.ok) return 1;
  const project = findProject(projects.value, parsed.project);
  if (!project) {
    writeError(output, `Project "${parsed.project}" not found`, json);
    return 1;
  }
  const to = Date.now();
  const from = Math.max(0, to - parsed.hours * 3_600_000);
  const result = await requestJson(
    () => apiGet(`/api/projects/${project.id}/stats/history?from=${from}&to=${to}`),
    json,
    "Failed to get history",
    output,
  );
  if (!result.ok) return 1;
  if (json) {
    output.stdout(`${JSON.stringify(result.value)}\n`);
    return 0;
  }
  const history = result.value;
  let rendered: string | undefined;
  try {
    rendered = isHistoryView(history) ? renderHistory(project.name, history) : undefined;
  } catch {
    rendered = undefined;
  }
  if (rendered === undefined) {
    writeError(output, "Invalid history response", json);
    return 1;
  }
  output.stdout(rendered);
  return 0;
}

type HistoryEventView = {
  occurred_at_ms: number;
  action: string;
  source: string;
  exit_code?: number | null;
};

type HistoryView = {
  from_ms: number;
  to_ms: number;
  events: HistoryEventView[];
  summary: {
    sample_count: number;
    running_sample_count: number;
    cpu_percent_avg: number | null;
    cpu_percent_max: number | null;
    mem_bytes_max: number | null;
    net_rx_bytes_total: number;
    net_tx_bytes_total: number;
    event_counts: Record<string, number>;
    has_gap: boolean;
  };
};

function isNullableNumber(value: unknown): value is number | null {
  return value === null || isFiniteNumber(value);
}

function isHistoryEvent(value: unknown): value is HistoryEventView {
  return (
    isRecord(value) &&
    isFiniteNumber(value.occurred_at_ms) &&
    typeof value.action === "string" &&
    typeof value.source === "string" &&
    (value.exit_code === undefined || isNullableNumber(value.exit_code))
  );
}

function isNumberRecord(value: unknown): value is Record<string, number> {
  return isRecord(value) && Object.values(value).every((count) => isFiniteNumber(count));
}

function isHistorySummary(value: unknown): value is HistoryView["summary"] {
  return (
    isRecord(value) &&
    isFiniteNumber(value.sample_count) &&
    isFiniteNumber(value.running_sample_count) &&
    isNullableNumber(value.cpu_percent_avg) &&
    isNullableNumber(value.cpu_percent_max) &&
    isNullableNumber(value.mem_bytes_max) &&
    isFiniteNumber(value.net_rx_bytes_total) &&
    isFiniteNumber(value.net_tx_bytes_total) &&
    isNumberRecord(value.event_counts) &&
    typeof value.has_gap === "boolean"
  );
}

function isHistoryView(value: unknown): value is HistoryView {
  return (
    isRecord(value) &&
    isFiniteNumber(value.from_ms) &&
    isFiniteNumber(value.to_ms) &&
    Array.isArray(value.events) &&
    value.events.every(isHistoryEvent) &&
    isHistorySummary(value.summary)
  );
}

function renderHistory(name: string, h: HistoryView): string {
  const lines: string[] = [];
  const s = h.summary;
  const windowH = Math.round(((h.to_ms - h.from_ms) / 3_600_000) * 10) / 10;

  lines.push(`${name} — history over ~${windowH}h`);
  if (s.has_gap) {
    lines.push("  \x1b[33m⚠ event gap recorded: events may be incomplete\x1b[0m");
  }
  lines.push(`  Samples:   ${s.sample_count} total, ${s.running_sample_count} running`);
  lines.push(
    `  CPU:       avg ${s.cpu_percent_avg ?? "n/a"}% / max ${s.cpu_percent_max ?? "n/a"}%`,
  );
  lines.push(`  Memory:    max ${s.mem_bytes_max !== null ? formatBytes(s.mem_bytes_max) : "n/a"}`);
  lines.push(
    `  Network:   in ${formatBytes(s.net_rx_bytes_total)} / out ${formatBytes(s.net_tx_bytes_total)}`,
  );
  const counts = Object.entries(s.event_counts);
  if (counts.length > 0) {
    lines.push(`  Events:    ${counts.map(([a, n]) => `${a} ${n}`).join(", ")}`);
  }

  const recent = h.events.slice(-10);
  if (recent.length > 0) {
    lines.push("\nRecent events:");
    for (const e of recent) {
      lines.push(`  ${new Date(e.occurred_at_ms).toISOString()}  ${eventLabel(e)}  (${e.source})`);
    }
  }
  if (s.sample_count === 0 && h.events.length === 0) {
    lines.push("  (no stored history in this window)");
  }
  return `${lines.join("\n")}\n`;
}
