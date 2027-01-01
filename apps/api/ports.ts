import db from "./db";
import { previewSettings } from "./deploy-settings";
import { getImageExposedPorts, getPublishedHostPorts } from "./docker";
import { writeWarn } from "./log";

export type PortMapping = {
  id: number;
  project_id: number;
  host_port: number;
  container_port: number;
  protocol: string;
};

const RESERVED_HOST_PORTS = new Set<number>([3000]);

export class NoAvailablePortError extends Error {
  constructor(containerPort: number) {
    super(`No available host port found starting from ${containerPort}`);
    this.name = "NoAvailablePortError";
  }
}

export function findAvailableHostPort(
  containerPort: number,
  publishedHostPorts: ReadonlySet<number>,
): number {
  let port = containerPort;
  for (let i = 0; i < 100 && port <= 65535; i++) {
    if (!RESERVED_HOST_PORTS.has(port)) {
      const existing = db
        .query("SELECT id FROM port_mappings WHERE host_port = ? AND protocol = 'tcp'")
        .get(port);
      if (!existing && !publishedHostPorts.has(port)) return port;
    }
    port++;
  }
  throw new NoAvailablePortError(containerPort);
}

export async function autoDetectPorts(
  projectId: number,
  imageTag: string,
  preview = false,
): Promise<PortMapping[]> {
  const pending = new Set(await getImageExposedPorts(imageTag));
  const project = db
    .query<{ container_id: string | null }, import("bun:sqlite").SQLQueryBindings[]>(
      "SELECT container_id FROM projects WHERE id = ?",
    )
    .get(projectId);
  const publishedHostPorts = pending.size
    ? await getPublishedHostPorts(project?.container_id)
    : new Set<number>();
  const assign = () => {
    for (const row of getProjectPorts(projectId)) {
      if (
        row.protocol === "tcp" &&
        !publishedHostPorts.has(row.host_port) &&
        pending.delete(row.container_port)
      )
        continue;
      db.query("DELETE FROM port_mappings WHERE id = ?").run(row.id);
    }
    const insert = db.query(
      "INSERT INTO port_mappings (project_id, host_port, container_port, protocol) VALUES (?, ?, ?, 'tcp')",
    );
    for (const containerPort of pending) {
      try {
        const hostPort = findAvailableHostPort(containerPort, publishedHostPorts);
        insert.run(projectId, hostPort, containerPort);
      } catch (e) {
        if (!(e instanceof NoAvailablePortError)) throw e;
        writeWarn(
          `[ports] project=${projectId} skipped container port ${containerPort}:`,
          e.message,
        );
      }
    }

    return getProjectPorts(projectId);
  };
  return preview ? previewSettings(assign) : db.transaction(assign)();
}

export function saveProjectPorts(
  projectId: number,
  ports: { host_port: number; container_port: number }[],
): void {
  db.query("DELETE FROM port_mappings WHERE project_id = ?").run(projectId);
  const insert = db.query(
    "INSERT INTO port_mappings (project_id, host_port, container_port, protocol) VALUES (?, ?, ?, 'tcp')",
  );
  for (const port of ports) insert.run(projectId, port.host_port, port.container_port);
}

export function getProjectPorts(projectId: number): PortMapping[] {
  return db
    .query<PortMapping, import("bun:sqlite").SQLQueryBindings[]>(
      "SELECT id, project_id, host_port, container_port, protocol FROM port_mappings WHERE project_id = ? ORDER BY container_port",
    )
    .all(projectId);
}
