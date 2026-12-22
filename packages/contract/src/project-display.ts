type PortPair = { host_port: number; container_port: number };

function isPortPair(value: unknown): value is PortPair {
  return (
    typeof value === "object" &&
    value !== null &&
    "host_port" in value &&
    typeof value.host_port === "number" &&
    "container_port" in value &&
    typeof value.container_port === "number"
  );
}

export function serverAddresses(ports: unknown): string[] {
  if (!Array.isArray(ports)) return [];
  return ports.filter(isPortPair).map((port) => `127.0.0.1:${port.host_port}`);
}

export function eventLabel(event: { action: string; exit_code?: number | null }): string {
  return typeof event.exit_code === "number"
    ? `${event.action} (exit ${event.exit_code})`
    : event.action;
}
