import db from "./db";
import { getImageExposedPorts } from "./docker";
import { writeWarn } from "./log";

export type PortMapping = {
  id: number;
  project_id: number;
  host_port: number;
  container_port: number;
  protocol: string;
};

const RESERVED_HOST_PORTS = new Set<number>([3000]);

function isHostPortAvailable(port: number): boolean {
  let listener: { stop(closeActiveConnections?: boolean): void } | null = null;
  try {
    listener = Bun.listen({
      hostname: "127.0.0.1",
      port,
      socket: { data() {} },
    });
    return true;
  } catch {
    return false;
  } finally {
    listener?.stop(true);
  }
}

export class NoAvailablePortError extends Error {
  constructor(containerPort: number) {
    super(`No available host port found starting from ${containerPort}`);
    this.name = "NoAvailablePortError";
  }
}

export function findAvailableHostPort(containerPort: number): number {
  let port = containerPort;
  for (let i = 0; i < 100; i++) {
    if (!RESERVED_HOST_PORTS.has(port)) {
      const existing = db
        .query("SELECT id FROM port_mappings WHERE host_port = ? AND protocol = 'tcp'")
        .get(port);
      if (!existing && isHostPortAvailable(port)) return port;
    }
    port++;
  }
  throw new NoAvailablePortError(containerPort);
}

export async function autoDetectPorts(
  projectId: number,
  imageTag: string,
  force = false,
): Promise<PortMapping[]> {
  if (!force) {
    const existing = getProjectPorts(projectId);
    if (existing.length > 0) return existing;
  }

  db.query("DELETE FROM port_mappings WHERE project_id = ?").run(projectId);

  const exposedPorts = await getImageExposedPorts(imageTag);
  if (exposedPorts.length === 0) return [];

  const insert = db.query(
    "INSERT OR IGNORE INTO port_mappings (project_id, host_port, container_port, protocol) VALUES (?, ?, ?, 'tcp')",
  );
  for (const containerPort of exposedPorts) {
    try {
      const hostPort = findAvailableHostPort(containerPort);
      insert.run(projectId, hostPort, containerPort);
    } catch (e) {
      if (!(e instanceof NoAvailablePortError)) throw e;
      writeWarn(`[ports] project=${projectId} skipped container port ${containerPort}:`, e.message);
    }
  }

  return getProjectPorts(projectId);
}

export function getProjectPorts(projectId: number): PortMapping[] {
  return db
    .query<PortMapping, import("bun:sqlite").SQLQueryBindings[]>(
      "SELECT id, project_id, host_port, container_port, protocol FROM port_mappings WHERE project_id = ? ORDER BY container_port",
    )
    .all(projectId);
}
