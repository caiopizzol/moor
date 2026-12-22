export type IsoDateString = string;

export type LiveStatus = "running" | "restarting" | "stopped" | "error" | "missing";

export type Project = {
  id: number;
  name: string;
  github_url: string | null;
  docker_image: string | null;
  branch: string;
  dockerfile: string;
  image_tag: string | null;
  container_id: string | null;
  status: string;
  domain: string | null;
  domain_port: number | null;
  restart_policy: string;
  memory_limit_mb: number | null;
  cpus: number | null;
  source_credential_id: number | null;
  command: string[] | null;
  entrypoint: string[] | null;
  live_status: LiveStatus | null;
  live_exit_code: number | null;
  live_checked_at: IsoDateString | null;
  live_error: string | null;
  created_at: IsoDateString;
  ports?: PortMapping[];
};

export type CreateProjectRequest = {
  name: string;
  github_url?: string | null;
  docker_image?: string | null;
  branch?: string;
  dockerfile?: string;
  domain?: string | null;
  domain_port?: number | null;
  restart_policy?: string;
  memory_limit_mb?: number | null;
  cpus?: number | null;
  source_credential_id?: number | null;
  command?: string[] | null;
  entrypoint?: string[] | null;
};

export type UpdateProjectRequest = Partial<CreateProjectRequest>;

export type DeployRequest = Omit<CreateProjectRequest, "github_url" | "docker_image"> & {
  github_url?: string;
  docker_image?: string;
  volumes?: Array<{ name: string; target: string }>;
  files?: CreateProjectFileRequest[];
  env?: Record<string, string>;
  run?: boolean;
  wait?: boolean;
  update_existing?: boolean;
};

export type DeploySummary = {
  action: "created" | "updated";
  project_id: number;
  project_name: string;
  env_keys: string[];
  run: boolean;
  env_changes_pending_restart: boolean;
};

export type Cron = {
  id: number;
  project_id: number;
  name: string;
  schedule: string;
  command: string;
  timeout_ms: number;
  enabled: number;
  created_at: IsoDateString;
};

export type CreateCronRequest = {
  name: string;
  schedule: string;
  command: string;
  timeout_ms?: number;
  enabled?: boolean | 0 | 1;
};

export type UpdateCronRequest = Partial<CreateCronRequest>;

export type Run = {
  id: number;
  cron_id: number | null;
  project_id: number;
  started_at: IsoDateString;
  finished_at: IsoDateString | null;
  exit_code: number | null;
  stdout: string | null;
  stderr: string | null;
  duration_ms: number | null;
  started_at_ms: number | null;
  finished_at_ms: number | null;
  stdout_total_bytes: number | null;
  stderr_total_bytes: number | null;
  status: "running" | "success" | "failed";
  kind?: "deploy" | "cron";
  cron_name?: string | null;
  cron_command?: string | null;
};

export type CompactRun = Omit<Run, "stdout" | "stderr"> & {
  stdout_bytes: number;
  stderr_bytes: number;
  stdout_total_bytes: number;
  stderr_total_bytes: number;
  cron_name: string | null;
  cron_command: string | null;
};

export type ListRunsResponse<T extends Run | CompactRun = Run> = {
  runs: T[];
  total: number;
};

export type BuildOutputResponse = Run | { output: null };

export type EnvVar = {
  id: number;
  project_id: number;
  key: string;
  value: string;
};

export type SetEnvVarsRequest = Array<{ key: string; value: string }>;

export type MergeEnvVarsRequest = {
  vars: Record<string, string>;
};

export type PortMapping = {
  id: number;
  project_id: number;
  host_port: number;
  container_port: number;
  protocol: string;
};

export type CreateProjectFileRequest =
  | { path: string; content: string; env_ref?: never; mode?: string }
  | { path: string; env_ref: string; content?: never; mode?: string };

export type SourceCredentialCheckRequest = {
  github_url: string;
  branch?: string;
  source_credential_id?: number;
};

export type ContainerStats =
  | {
      running: true;
      cpu_percent: number;
      memory_bytes: number;
      memory_limit_bytes: number;
      memory_percent: number;
      network_rx_bytes: number;
      network_tx_bytes: number;
      block_read_bytes: number;
      block_write_bytes: number;
      pids: number;
    }
  | {
      running: false;
      cpu_percent: 0;
      memory_bytes: 0;
      memory_limit_bytes: 0;
      memory_percent: 0;
      network_rx_bytes: 0;
      network_tx_bytes: 0;
      block_read_bytes: 0;
      block_write_bytes: 0;
      pids: 0;
    };

export type ProjectHistorySample = {
  sampled_at_ms: number;
  status: string;
  cpu_percent: number | null;
  mem_bytes: number | null;
  mem_percent: number | null;
  net_rx_rate: number | null;
  net_tx_rate: number | null;
  blk_read_rate: number | null;
  blk_write_rate: number | null;
  pids: number | null;
};

export type ProjectHistoryEvent = {
  occurred_at_ms: number;
  source: string;
  action: string;
  container_id: string | null;
  time_nano: number | null;
  exit_code?: number | null;
};

export type ProjectHistorySummary = {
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

export type ProjectHistory = {
  from_ms: number;
  to_ms: number;
  samples: ProjectHistorySample[];
  events: ProjectHistoryEvent[];
  summary: ProjectHistorySummary;
};

export type ServerStats = {
  hostname: string;
  os: string;
  uptime: string;
  cpu: { percent: number; cores: number };
  load: { one_min: number; cores: number; normalized_percent: number };
  memory: { total: string; used: string; percent: number };
  disk: { total: string; used: string; percent: number };
  disks: Array<{ mount: string; total: string; used: string; percent: number; label?: string }>;
  containers: { running: number; total: number };
  docker: DockerDisk | null;
};

export type DockerDiskCategory = {
  bytes: number;
  reclaimable_bytes: number;
  count: number;
  unused_count: number;
};

export type DockerDisk = {
  images: DockerDiskCategory;
  containers: DockerDiskCategory & { stopped_count: number };
  volumes: DockerDiskCategory;
  build_cache: { bytes: number; reclaimable_bytes: number; count: number };
};

export type LogsResponse = {
  logs: string;
  state?: "ok" | "restarting" | "exited" | "no_container" | "missing";
  lastTimestamp?: number;
};

export type TerminalSession = {
  execId: string;
  projectId: number;
  startedAt: IsoDateString;
  lastCommand: string;
};

export type ListTerminalSessionsResponse = {
  sessions: TerminalSession[];
};
