import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const installer = join(import.meta.dir, "public/install");
let root = "";
let target = "";

function stub(name: string, body: string): void {
  const path = join(root, "bin", name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "moor-install-"));
  target = join(root, "moor");
  mkdirSync(join(root, "bin"));
  mkdirSync(target);
  stub("curl", 'while [ "$1" != "-o" ]; do shift; done; echo "services: {}" > "$2"');
  stub("docker", "exit 0");
  stub("id", "echo 1000");
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function install(args: string[] = [], env: Record<string, string> = {}): string {
  const result = Bun.spawnSync(["sh", installer, ...args], {
    cwd: target,
    env: { PATH: `${join(root, "bin")}:/usr/bin:/bin`, ...env },
  });
  expect(result.exitCode).toBe(0);
  return result.stdout.toString();
}

function envFileMode(): number {
  return statSync(join(target, ".env")).mode & 0o777;
}

test("only the owner can read the generated password and API key", async () => {
  install(["--with-api-key"]);

  expect(envFileMode()).toBe(0o600);
  const env = await Bun.file(join(target, ".env")).text();
  expect(env).toMatch(/^MOOR_INITIAL_PASSWORD=\w{24}$/m);
  expect(env).toMatch(/^MOOR_API_KEY=\w{40}$/m);
});

test("an existing readable .env is locked down and keeps its password", async () => {
  const path = join(target, ".env");
  writeFileSync(path, "MOOR_INITIAL_PASSWORD=mine\nMOOR_API_KEY=\n");
  chmodSync(path, 0o644);
  install(["--with-api-key"]);

  expect(envFileMode()).toBe(0o600);
  const env = await Bun.file(path).text();
  expect(env).toContain("MOOR_INITIAL_PASSWORD=mine\n");
  expect(env).toMatch(/^MOOR_API_KEY=\w{40}$/m);
});

test("the next step uses sudo only when this user cannot reach Docker", () => {
  expect(install()).toContain("Run: docker compose up -d");
  stub("docker", '[ "$1" != "info" ]');
  expect(install()).toContain("Run: sudo docker compose up -d");
  stub("id", "echo 0");
  expect(install()).toContain("Run: docker compose up -d");
});

test("an install run with sudo hands its files back and keeps using sudo", async () => {
  const log = join(root, "chown.log");
  stub("id", "echo 0");
  stub("chown", `echo "$@" > "${log}"`);
  const output = install([], { SUDO_USER: "me", SUDO_UID: "1001", SUDO_GID: "1002" });

  expect(output).toContain("Run: sudo docker compose up -d");
  expect(await Bun.file(log).text()).toBe("-h 1001:1002 .env docker-compose.yml\n");
  expect(envFileMode()).toBe(0o600);
});
