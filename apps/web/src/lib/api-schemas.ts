import { z } from "zod";
import type {
  BuildOutputResponse,
  ContainerStats,
  Cron,
  ExecResponse,
  EnvVar,
  ListRunsResponse,
  ListTerminalSessionsResponse,
  LogsResponse,
  PortMapping,
  Project,
  ProjectHistory,
  Run,
  ServerStats,
} from "@moor-sh/contract";

const nullableString = z.string().nullable();
const nullableNumber = z.number().nullable();

export const dnsSchema = z.object({
  resolves: z.boolean(),
  ip: z.string().nullable(),
  serverIp: z.string().nullable(),
});
export const authStatusSchema = z.object({
  authenticated: z.boolean(),
  needsSetup: z.literal(true).optional(),
});
export const okSchema = z.object({ ok: z.boolean() });
export const messageSchema = z.object({ message: z.string() });

export const projectSchema: z.ZodType<Project> = z.object({
  id: z.number(),
  name: z.string(),
  github_url: nullableString,
  docker_image: nullableString,
  branch: z.string(),
  dockerfile: z.string(),
  image_tag: nullableString,
  container_id: nullableString,
  status: z.string(),
  domain: nullableString,
  domain_port: nullableNumber,
  restart_policy: z.string(),
  memory_limit_mb: nullableNumber,
  cpus: nullableNumber,
  source_credential_id: nullableNumber,
  command: z.array(z.string()).nullable(),
  entrypoint: z.array(z.string()).nullable(),
  live_status: z.enum(["running", "restarting", "stopped", "error", "missing"]).nullable(),
  live_exit_code: nullableNumber,
  live_checked_at: nullableString,
  live_error: nullableString,
  created_at: z.string(),
  ports: z
    .array(
      z.object({
        id: z.number(),
        project_id: z.number(),
        host_port: z.number(),
        container_port: z.number(),
        protocol: z.string(),
      }),
    )
    .optional(),
});
export const projectsSchema = z.array(projectSchema);

export const cronSchema: z.ZodType<Cron> = z.object({
  id: z.number(),
  project_id: z.number(),
  name: z.string(),
  schedule: z.string(),
  command: z.string(),
  timeout_ms: z.number(),
  enabled: z.number(),
  created_at: z.string(),
});
export const cronsSchema = z.array(cronSchema);
export const envVarSchema: z.ZodType<EnvVar> = z.object({
  id: z.number(),
  project_id: z.number(),
  key: z.string(),
  value: z.string(),
});
export const envVarsSchema = z.array(envVarSchema);
export const portMappingSchema: z.ZodType<PortMapping> = z.object({
  id: z.number(),
  project_id: z.number(),
  host_port: z.number(),
  container_port: z.number(),
  protocol: z.string(),
});
export const portMappingsSchema = z.array(portMappingSchema);

export const runSchema: z.ZodType<Run> = z.object({
  id: z.number(),
  cron_id: nullableNumber,
  project_id: z.number(),
  started_at: z.string(),
  finished_at: nullableString,
  exit_code: nullableNumber,
  stdout: nullableString,
  stderr: nullableString,
  duration_ms: nullableNumber,
  started_at_ms: nullableNumber,
  finished_at_ms: nullableNumber,
  stdout_total_bytes: nullableNumber,
  stderr_total_bytes: nullableNumber,
  status: z.enum(["running", "success", "failed"]),
  cron_name: nullableString.optional(),
  cron_command: nullableString.optional(),
});
export const runsSchema: z.ZodType<ListRunsResponse> = z.object({
  runs: z.array(runSchema),
  total: z.number(),
});
export const buildOutputSchema: z.ZodType<BuildOutputResponse> = z.union([
  runSchema,
  z.object({ output: z.null() }),
]);

export const logsSchema: z.ZodType<LogsResponse> = z.object({
  logs: z.string(),
  state: z.enum(["ok", "restarting", "exited", "no_container", "missing"]).optional(),
  lastTimestamp: z.number().optional(),
});
export const execSchema: z.ZodType<ExecResponse> = z.object({
  exitCode: z.number(),
  stdout: z.string(),
  stderr: z.string(),
});
export const containerStatsSchema: z.ZodType<ContainerStats> = z.union([
  z.object({
    running: z.literal(true),
    cpu_percent: z.number(),
    memory_bytes: z.number(),
    memory_limit_bytes: z.number(),
    memory_percent: z.number(),
    network_rx_bytes: z.number(),
    network_tx_bytes: z.number(),
    block_read_bytes: z.number(),
    block_write_bytes: z.number(),
    pids: z.number(),
  }),
  z.object({
    running: z.literal(false),
    cpu_percent: z.literal(0),
    memory_bytes: z.literal(0),
    memory_limit_bytes: z.literal(0),
    memory_percent: z.literal(0),
    network_rx_bytes: z.literal(0),
    network_tx_bytes: z.literal(0),
    block_read_bytes: z.literal(0),
    block_write_bytes: z.literal(0),
    pids: z.literal(0),
  }),
]);

const historySample = z.object({
  sampled_at_ms: z.number(),
  status: z.string(),
  cpu_percent: nullableNumber,
  mem_bytes: nullableNumber,
  mem_percent: nullableNumber,
  net_rx_rate: nullableNumber,
  net_tx_rate: nullableNumber,
  blk_read_rate: nullableNumber,
  blk_write_rate: nullableNumber,
  pids: nullableNumber,
});
const historyEvent = z.object({
  occurred_at_ms: z.number(),
  source: z.string(),
  action: z.string(),
  container_id: nullableString,
  time_nano: nullableNumber,
  exit_code: nullableNumber.optional(),
});
const historySummary = z.object({
  sample_count: z.number(),
  running_sample_count: z.number(),
  cpu_percent_avg: nullableNumber,
  cpu_percent_max: nullableNumber,
  mem_bytes_max: nullableNumber,
  net_rx_bytes_total: z.number(),
  net_tx_bytes_total: z.number(),
  event_counts: z.record(z.string(), z.number()),
  has_gap: z.boolean(),
});
export const projectHistorySchema: z.ZodType<ProjectHistory> = z.object({
  from_ms: z.number(),
  to_ms: z.number(),
  samples: z.array(historySample),
  events: z.array(historyEvent),
  summary: historySummary,
});

const diskCategory = z.object({
  bytes: z.number(),
  reclaimable_bytes: z.number(),
  count: z.number(),
  unused_count: z.number(),
});
export const serverStatsSchema: z.ZodType<ServerStats> = z.object({
  hostname: z.string(),
  os: z.string(),
  uptime: z.string(),
  cpu: z.object({ percent: z.number(), cores: z.number() }),
  load: z.object({ one_min: z.number(), cores: z.number(), normalized_percent: z.number() }),
  memory: z.object({ total: z.string(), used: z.string(), percent: z.number() }),
  disk: z.object({ total: z.string(), used: z.string(), percent: z.number() }),
  disks: z.array(
    z.object({
      mount: z.string(),
      total: z.string(),
      used: z.string(),
      percent: z.number(),
      label: z.string().optional(),
    }),
  ),
  containers: z.object({ running: z.number(), total: z.number() }),
  docker: z
    .object({
      images: diskCategory,
      containers: diskCategory.extend({ stopped_count: z.number() }),
      volumes: diskCategory,
      build_cache: z.object({
        bytes: z.number(),
        reclaimable_bytes: z.number(),
        count: z.number(),
      }),
    })
    .nullable(),
});
export const terminalSessionsSchema: z.ZodType<ListTerminalSessionsResponse> = z.object({
  sessions: z.array(
    z.object({
      execId: z.string(),
      projectId: z.number(),
      startedAt: z.string(),
      lastCommand: z.string(),
    }),
  ),
});
export const undefinedSchema = z.undefined();
