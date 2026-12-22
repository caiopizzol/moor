export function runKind(run: { kind?: unknown; cron_id?: unknown; cron_name?: unknown }): string {
  if (typeof run.cron_name === "string") return `cron(${run.cron_name})`;
  return run.kind === "cron" || typeof run.cron_id === "number" ? "cron" : "deploy";
}
