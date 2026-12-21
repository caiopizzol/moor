import db from "./db";
import { getImageExposedPorts } from "./docker";

export type PortMapping = {
  id: number;
  project_id: number;
  host_port: number;
  container_port: number;
  protocol: string;
};

const RESERVED_HOST_PORTS = new Set<number>([3000]);

export function findAvailableHostPort(containerPort: number): number {
  let port = containerPort;
  for (let i = 0; i < 100; i++) {
    if (!RESERVED_HOST_PORTS.has(port)) {
      const existing = db
        .query("SELECT id FROM port_mappings WHERE host_port = ? AND protocol = 'tcp'")
        .get(port);
      if (!existing) return port;
    }
    port++;
  }
  throw new Error(`No available host port found starting from ${containerPort}`);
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
    } catch {}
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
