import { isAbsolute, relative as relativePath, resolve as resolvePath } from "node:path";
import { SOCKET as SOCKET_PATH } from "./docker";
import { isJsonObject, readJsonValue } from "./http";

export const REQUIRED_COMPOSE_LABELS = {
  project: "com.docker.compose.project",
  service: "com.docker.compose.service",
  workingDir: "com.docker.compose.project.working_dir",
  configFiles: "com.docker.compose.project.config_files",
} as const;

export type ComposeLabels = {
  project: string;
  service: string;
  working_dir: string;
  config_files: string[];
};

export type MountRecord =
  | { type: "volume"; name: string; source: string; destination: string }
  | { type: "bind"; source: string; destination: string };

export type ComposeContext = {
  labels: ComposeLabels;
  data_mount: MountRecord;
  default_network: string;
};

export type DiscoveryError = {
  reason:
    | "no_hostname"
    | "inspect_failed"
    | "missing_labels"
    | "invalid_working_dir"
    | "no_config_files"
    | "config_file_outside_working_dir"
    | "no_data_mount"
    | "no_network";
  message: string;
};

export function isUnderDir(file: string, dir: string): boolean {
  if (!isAbsolute(file) || !isAbsolute(dir)) return false;
  const rel = relativePath(dir, file);

  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

export type DiscoveryResult =
  | { ok: true; context: ComposeContext }
  | { ok: false; error: DiscoveryError };

export function parseConfigFiles(raw: string | undefined | null, workingDir: string): string[] {
  if (!raw) return [];
  const parts = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return parts.map((p) => (isAbsolute(p) ? p : resolvePath(workingDir, p)));
}

export function parseLabels(
  labels: Record<string, string> | undefined | null,
): { ok: true; labels: ComposeLabels } | { ok: false; error: DiscoveryError } {
  const L = labels ?? {};
  const missing: string[] = [];
  const project = L[REQUIRED_COMPOSE_LABELS.project];
  const service = L[REQUIRED_COMPOSE_LABELS.service];
  const workingDir = L[REQUIRED_COMPOSE_LABELS.workingDir];
  const configRaw = L[REQUIRED_COMPOSE_LABELS.configFiles];
  if (!project) missing.push(REQUIRED_COMPOSE_LABELS.project);
  if (!service) missing.push(REQUIRED_COMPOSE_LABELS.service);
  if (!workingDir) missing.push(REQUIRED_COMPOSE_LABELS.workingDir);
  if (!configRaw) missing.push(REQUIRED_COMPOSE_LABELS.configFiles);
  if (!project || !service || !workingDir || !configRaw) {
    return {
      ok: false,
      error: {
        reason: "missing_labels",
        message: `missing required Compose labels: ${missing.join(", ")}`,
      },
    };
  }
  if (!isAbsolute(workingDir)) {
    return {
      ok: false,
      error: {
        reason: "invalid_working_dir",
        message: `working_dir must be an absolute path, got: ${workingDir}`,
      },
    };
  }
  const configFiles = parseConfigFiles(configRaw, workingDir);
  if (configFiles.length === 0) {
    return {
      ok: false,
      error: { reason: "no_config_files", message: "config_files label is empty after parsing" },
    };
  }

  for (const cf of configFiles) {
    if (!isUnderDir(cf, workingDir)) {
      return {
        ok: false,
        error: {
          reason: "config_file_outside_working_dir",
          message: `Compose config_files entry ${cf} is not under working_dir ${workingDir}; the respawner only bind-mounts working_dir, so this file is invisible to it. Recreate moor without the host-only -f override (e.g. \`docker compose up -d --force-recreate moor\` with just the in-repo compose files) before running moor server update apply. See #99.`,
        },
      };
    }
  }
  return {
    ok: true,
    labels: {
      project,
      service,
      working_dir: workingDir,
      config_files: configFiles,
    },
  };
}

type RawMount = {
  Type?: string;
  Name?: string;
  Source?: string;
  Destination?: string;
};

export function findDataMount(
  mounts: RawMount[] | undefined | null,
  destination = "/app/data",
): { ok: true; mount: MountRecord } | { ok: false; error: DiscoveryError } {
  const list = mounts ?? [];
  const m = list.find((x) => x.Destination === destination);
  if (!m) {
    return {
      ok: false,
      error: {
        reason: "no_data_mount",
        message: `no mount found at destination ${destination}; respawner cannot share data volume`,
      },
    };
  }
  if (!m.Source) {
    return {
      ok: false,
      error: { reason: "no_data_mount", message: `mount at ${destination} has no Source field` },
    };
  }
  if (m.Type === "volume") {
    if (!m.Name) {
      return {
        ok: false,
        error: {
          reason: "no_data_mount",
          message: `volume mount at ${destination} has no Name field; cannot mount by name`,
        },
      };
    }
    return { ok: true, mount: { type: "volume", name: m.Name, source: m.Source, destination } };
  }
  if (m.Type === "bind") {
    return { ok: true, mount: { type: "bind", source: m.Source, destination } };
  }
  return {
    ok: false,
    error: {
      reason: "no_data_mount",
      message: `mount at ${destination} has unsupported type=${m.Type ?? "unknown"}`,
    },
  };
}

export function findDefaultNetwork(
  networks: Record<string, unknown> | undefined | null,
  project?: string,
): { ok: true; name: string } | { ok: false; error: DiscoveryError } {
  const keys = networks ? Object.keys(networks) : [];
  const [first] = keys;
  if (first === undefined) {
    return {
      ok: false,
      error: {
        reason: "no_network",
        message: "container has no NetworkSettings.Networks entries; cannot attach respawner",
      },
    };
  }
  if (project) {
    const preferred = `${project}_default`;
    if (keys.includes(preferred)) return { ok: true, name: preferred };
  }
  return { ok: true, name: first };
}

export type InspectPayload = {
  Config?: { Labels?: Record<string, string> | null };
  Mounts?: RawMount[];
  NetworkSettings?: { Networks?: Record<string, unknown> | null };
};

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function parseStringRecord(value: unknown): Record<string, string> | null {
  if (!isJsonObject(value)) return null;
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string") out[key] = entry;
  }
  return out;
}

function parseRawMount(value: unknown): RawMount | null {
  if (!isJsonObject(value)) return null;
  return {
    Type: optionalString(value.Type),
    Name: optionalString(value.Name),
    Source: optionalString(value.Source),
    Destination: optionalString(value.Destination),
  };
}

export function parseInspectPayload(value: unknown): InspectPayload | null {
  if (!isJsonObject(value)) return null;
  const payload: InspectPayload = {};
  if (isJsonObject(value.Config)) {
    payload.Config = { Labels: parseStringRecord(value.Config.Labels) };
  }
  if (Array.isArray(value.Mounts)) {
    payload.Mounts = value.Mounts.map(parseRawMount).filter((m): m is RawMount => m !== null);
  }
  if (isJsonObject(value.NetworkSettings)) {
    const networks = value.NetworkSettings.Networks;
    payload.NetworkSettings = { Networks: isJsonObject(networks) ? networks : null };
  }
  return payload;
}

export function buildContextFromInspect(payload: InspectPayload): DiscoveryResult {
  const labels = parseLabels(payload.Config?.Labels);
  if (!labels.ok) return { ok: false, error: labels.error };
  const mount = findDataMount(payload.Mounts);
  if (!mount.ok) return { ok: false, error: mount.error };

  const network = findDefaultNetwork(payload.NetworkSettings?.Networks, labels.labels.project);
  if (!network.ok) return { ok: false, error: network.error };
  return {
    ok: true,
    context: { labels: labels.labels, data_mount: mount.mount, default_network: network.name },
  };
}

export type SelfInspector = () => Promise<
  { ok: true; payload: InspectPayload } | { ok: false; message: string }
>;

export const realSelfInspect: SelfInspector = async () => {
  const hostname = process.env.HOSTNAME;
  if (!hostname) return { ok: false, message: "HOSTNAME env var unset" };
  try {
    const res = await fetch(`http://localhost/v1.44/containers/${hostname}/json`, {
      unix: SOCKET_PATH,
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return { ok: false, message: `docker inspect -> ${res.status}` };
    const payload = parseInspectPayload(await readJsonValue(res));
    if (!payload) return { ok: false, message: "docker inspect returned an invalid payload" };
    return { ok: true, payload };
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e) };
  }
};

export async function discoverComposeContext(
  inspector: SelfInspector = realSelfInspect,
): Promise<DiscoveryResult> {
  const r = await inspector();
  if (!r.ok) {
    if (r.message === "HOSTNAME env var unset") {
      return { ok: false, error: { reason: "no_hostname", message: r.message } };
    }
    return { ok: false, error: { reason: "inspect_failed", message: r.message } };
  }
  return buildContextFromInspect(r.payload);
}
