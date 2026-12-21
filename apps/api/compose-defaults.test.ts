import { expect, test } from "bun:test";

test("shipped Compose keeps the admin port on loopback", async () => {
  const parsed: unknown = Bun.YAML.parse(
    await Bun.file(new URL("../../docker-compose.yml", import.meta.url)).text(),
  );
  if (!isCompose(parsed)) throw new Error("invalid compose fixture");
  const compose = parsed;
  const moor = compose.services.moor;
  expect(moor.network_mode).not.toBe("host");

  const ports = moor.ports.map((port) => {
    if (typeof port !== "string") return port;

    const match = /^(\[[^\]]+\]|[^:]+):(\d+):(\d+)(?:\/(tcp|udp))?$/.exec(port);
    expect(match, `Expected an explicit host binding: ${port}`).not.toBeNull();
    if (!match) throw new Error(`Expected an explicit host binding: ${port}`);
    const [, hostIp, , target, protocol] = match;
    if (hostIp === undefined || target === undefined) {
      throw new Error(`Expected an explicit host binding: ${port}`);
    }
    return {
      host_ip: hostIp.replace(/^\[|\]$/g, ""),
      target,
      protocol: protocol ?? "tcp",
    };
  });

  for (const port of ports) {
    expect(String(port.target)).toMatch(/^\d+$/);
  }

  function isCompose(value: unknown): value is {
    services: {
      moor: {
        network_mode?: string;
        ports: Array<string | { target: number | string; host_ip?: string; protocol?: string }>;
      };
    };
  } {
    if (typeof value !== "object" || value === null || !("services" in value)) return false;
    const services = value.services;
    if (typeof services !== "object" || services === null || !("moor" in services)) return false;
    const moor = services.moor;
    return (
      typeof moor === "object" && moor !== null && "ports" in moor && Array.isArray(moor.ports)
    );
  }
  const adminPorts = ports.filter((port) => Number(port.target) === 3000);
  expect(adminPorts.length).toBeGreaterThan(0);
  for (const port of adminPorts) {
    expect(port.protocol ?? "tcp").toBe("tcp");
    expect(port.host_ip === "127.0.0.1" || port.host_ip === "::1").toBe(true);
  }
});
