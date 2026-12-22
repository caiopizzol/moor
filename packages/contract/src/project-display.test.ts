import { expect, test } from "bun:test";
import { eventLabel, serverAddresses } from "./project-display";

test("published ports are shown as addresses that work on the server", () => {
  const ports = [
    { host_port: 81, container_port: 80 },
    { host_port: 9090, container_port: 9090 },
  ];
  expect(serverAddresses(ports)).toEqual(["127.0.0.1:81", "127.0.0.1:9090"]);
});

test("a server that sends no ports has no addresses", () => {
  expect(serverAddresses(undefined)).toEqual([]);
  expect(serverAddresses([{ host_port: "81" }])).toEqual([]);
});

test("a crash event shows its exit code, other events only their name", () => {
  expect(eventLabel({ action: "die", exit_code: 137 })).toBe("die (exit 137)");
  expect(eventLabel({ action: "start", exit_code: null })).toBe("start");
  expect(eventLabel({ action: "start" })).toBe("start");
});
