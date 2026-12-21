import { apiGet } from "../client";
import {
  type CommandOutput,
  defaultCommandOutput,
  isFiniteNumber,
  isRecord,
  requestJson,
  writeError,
} from "../protocol";

export async function statsCommand(
  args: string[] = [],
  output: CommandOutput = defaultCommandOutput,
): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    output.stdout("Usage: moor stats [--json]\n");
    return 0;
  }
  const json = args.includes("--json");
  const unknown = args.find((arg) => arg !== "--json");
  if (unknown !== undefined) {
    writeError(output, `Unexpected argument: ${unknown}`, json);
    return 1;
  }
  const result = await requestJson(
    () => apiGet("/api/server/stats"),
    json,
    "Failed to get stats",
    output,
  );
  if (!result.ok) return 1;
  if (json) {
    output.stdout(`${JSON.stringify(result.value)}\n`);
    return 0;
  }
  const rendered = renderStats(result.value);
  if (rendered === undefined) {
    writeError(output, "Invalid stats response", json);
    return 1;
  }
  output.stdout(rendered);
  return 0;
}

type DiskRow = { mount: string; total: string; used: string; percent: number; label?: string };

function isUsage(
  value: unknown,
): value is Record<string, unknown> & { total: string; used: string; percent: number } {
  return (
    isRecord(value) &&
    typeof value.total === "string" &&
    typeof value.used === "string" &&
    isFiniteNumber(value.percent)
  );
}

function readDisk(value: unknown): DiskRow | undefined {
  if (!isUsage(value) || typeof value.mount !== "string") return undefined;
  if (value.label !== undefined && typeof value.label !== "string") return undefined;
  return {
    mount: value.mount,
    total: value.total,
    used: value.used,
    percent: value.percent,
    ...(value.label === undefined ? {} : { label: value.label }),
  };
}

function readDisks(stats: Record<string, unknown>): DiskRow[] | undefined {
  if (Array.isArray(stats.disks) && stats.disks.length > 0) {
    const disks: DiskRow[] = [];
    for (const entry of stats.disks) {
      const disk = readDisk(entry);
      if (!disk) return undefined;
      disks.push(disk);
    }
    return disks;
  }
  if (stats.disks !== undefined && !Array.isArray(stats.disks)) return undefined;
  const legacy = readDisk(isRecord(stats.disk) ? { mount: "/", ...stats.disk } : undefined);
  return legacy ? [legacy] : undefined;
}

function renderStats(s: unknown): string | undefined {
  if (
    !isRecord(s) ||
    typeof s.hostname !== "string" ||
    typeof s.os !== "string" ||
    typeof s.uptime !== "string" ||
    !isRecord(s.cpu) ||
    !isFiniteNumber(s.cpu.percent) ||
    !isFiniteNumber(s.cpu.cores) ||
    !isUsage(s.memory) ||
    !isRecord(s.containers) ||
    !isFiniteNumber(s.containers.running) ||
    !isFiniteNumber(s.containers.total)
  ) {
    return undefined;
  }
  const disks = readDisks(s);
  if (!disks) return undefined;
  const lines = [
    `Host:        ${s.hostname}`,
    `OS:          ${s.os}`,
    `Uptime:      ${s.uptime}`,
    `CPU:         ${s.cpu.percent}% (${s.cpu.cores} cores)`,
    `Memory:      ${s.memory.used} / ${s.memory.total} (${s.memory.percent}%)`,
  ];
  disks.forEach((d, i) => {
    const prefix = i === 0 ? "Disk:" : "     ";
    const name = d.label ? `${d.label} (${d.mount})` : d.mount;
    lines.push(`${prefix}        ${name}  ${d.used} / ${d.total} (${d.percent}%)`);
  });
  lines.push(`Containers:  ${s.containers.running} running / ${s.containers.total} total`);
  return `${lines.join("\n")}\n`;
}
