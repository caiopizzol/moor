import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "entrypoint.sh");
const TEST_ROOT = mkdtempSync(join(tmpdir(), "respawner-script-test-"));

afterAll(() => {
  rmSync(TEST_ROOT, { recursive: true, force: true });
});

type StubBehavior = {
  docker?: string;
  curl?: string;
};

function newTestDir(): string {
  const d = mkdtempSync(join(TEST_ROOT, "case-"));
  return d;
}

function writeStubs(stubsDir: string, b: StubBehavior): void {
  const dockerBody =
    b.docker ??
    `case "$1" in
  version) exit 0 ;;
  compose)
    shift
    echo "[stub-docker-compose] $@"
    exit 0
    ;;
  tag) exit 0 ;;
  *) exit 0 ;;
esac`;
  const curlBody = b.curl ?? `exit 0`;

  const dockerLog = join(stubsDir, "docker.log");

  const dockerWithLog = `echo "$@" >> "${dockerLog}"\n${dockerBody}`;
  writeFileSync(join(stubsDir, "docker"), `#!/bin/sh\n${dockerWithLog}\n`);
  chmodSync(join(stubsDir, "docker"), 0o755);
  writeFileSync(join(stubsDir, "curl"), `#!/bin/sh\n${curlBody}\n`);
  chmodSync(join(stubsDir, "curl"), 0o755);
}

function readDockerLog(stubsDir: string): string[] {
  const p = join(stubsDir, "docker.log");
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf-8")
    .split("\n")
    .filter((s) => s.length > 0);
}

function writeContext(
  dataDir: string,
  auditId: number,
  overrides: Partial<{
    service: string;
    working_dir: string;
    target_digest: string;
    prev_image_id: string | null;
    config_files: string[];
  }> = {},
): void {
  const ctx = {
    audit_id: auditId,
    target_digest: overrides.target_digest ?? `sha256:${"a".repeat(64)}`,

    prev_image_id:
      "prev_image_id" in overrides ? overrides.prev_image_id : `sha256:${"b".repeat(64)}`,
    service: overrides.service ?? "moor",
    working_dir: overrides.working_dir ?? "/root/moor",
    config_files: overrides.config_files ?? ["/root/moor/docker-compose.yml"],
    data_mount: {
      type: "volume" as const,
      name: "moor_moor-data",
      source: "/var/lib/docker/volumes/moor_moor-data/_data",
      destination: "/app/data",
    },
    network: "moor_default",
  };
  writeFileSync(join(dataDir, `.update-context-${auditId}.json`), JSON.stringify(ctx, null, 2));
}

async function runApply(opts: {
  dataDir: string;
  stubsDir: string;
  auditId: number;
  shrinkTimeouts?: boolean;
}): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const preamble = opts.shrinkTimeouts
    ? "export HEALTH_TIMEOUT_SECONDS=2 HEALTH_INTERVAL_SECONDS=1 WAIT_TIMEOUT_SECONDS=2 START_DELAY_SECONDS=0\n"
    : "export START_DELAY_SECONDS=0\n";

  const proc = Bun.spawn(["/bin/sh", "-c", `${preamble}exec '${SCRIPT}' apply`], {
    env: {
      ...process.env,
      PATH: `${opts.stubsDir}:${process.env.PATH ?? ""}`,
      MOOR_AUDIT_ID: String(opts.auditId),
      MOOR_DATA_DIR: opts.dataDir,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const exitCode = await proc.exited;
  return { exitCode, stdout, stderr };
}

function readMarker(
  dataDir: string,
  auditId: number,
): {
  audit_id: number;
  state: string;
  error_log?: string;
  rollback_error?: string;
} {
  const p = join(dataDir, `.update-result-${auditId}.json`);
  const value: unknown = JSON.parse(readFileSync(p, "utf-8"));
  if (!isRecord(value)) {
    throw new Error("invalid update marker");
  }
  if (typeof value.audit_id !== "number" || typeof value.state !== "string") {
    throw new Error("invalid update marker fields");
  }
  return {
    audit_id: value.audit_id,
    state: value.state,
    ...(typeof value.error_log === "string" ? { error_log: value.error_log } : {}),
    ...(typeof value.rollback_error === "string" ? { rollback_error: value.rollback_error } : {}),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function listJunk(dataDir: string): string[] {
  return readdirSync(dataDir).filter((n) => n.includes(".tmp."));
}

describe("respawner entrypoint apply: docker pull failure (#105)", () => {
  test("docker pull failure → marker 'failed', NO docker tag, NO compose up, NO rollback", async () => {
    const dir = newTestDir();
    const stubs = newTestDir();
    writeContext(dir, 1);

    writeStubs(stubs, {
      docker: `case "$1" in
  version) exit 0 ;;
  pull)
    echo "Error response from daemon: manifest unknown" >&2
    exit 1
    ;;
  tag)
    echo "[stub] unexpected: docker tag reached after pull failure" >&2
    exit 99
    ;;
  compose)
    echo "[stub] unexpected: docker compose reached after pull failure" >&2
    exit 99
    ;;
  *) exit 0 ;;
esac`,
    });
    const r = await runApply({ dataDir: dir, stubsDir: stubs, auditId: 1, shrinkTimeouts: true });
    expect(r.exitCode).toBe(1);

    const marker = readMarker(dir, 1);
    expect(marker.state).toBe("failed");
    expect(marker.error_log).toContain("docker pull");
    expect(marker.error_log).toContain("manifest unknown");
    expect(marker.rollback_error).toBeUndefined();

    const calls = readDockerLog(stubs);
    expect(calls.some((l) => l.startsWith("tag "))).toBe(false);
    expect(calls.some((l) => l.startsWith("compose "))).toBe(false);

    expect(existsSync(join(dir, ".update-rollback-1.yml"))).toBe(false);
    expect(existsSync(join(dir, ".update-override-1.yml"))).toBe(false);
    expect(listJunk(dir)).toEqual([]);
  });
});

describe("respawner entrypoint apply: docker tag failure on apply (#105)", () => {
  test("docker pull ok but docker tag fails → marker 'failed', NO compose up, NO rollback", async () => {
    const dir = newTestDir();
    const stubs = newTestDir();
    writeContext(dir, 11);

    writeStubs(stubs, {
      docker: `case "$1" in
  version) exit 0 ;;
  pull) exit 0 ;;
  tag)
    case "$2" in
      ghcr.io/caiopizzol/moor@*)
        echo "Error: no such image" >&2
        exit 1
        ;;
      *)
        echo "[stub] unexpected docker tag arg: $2" >&2
        exit 99
        ;;
    esac
    ;;
  compose)
    echo "[stub] unexpected: compose reached after tag failure" >&2
    exit 99
    ;;
  *) exit 0 ;;
esac`,
    });
    const r = await runApply({ dataDir: dir, stubsDir: stubs, auditId: 11, shrinkTimeouts: true });
    expect(r.exitCode).toBe(1);

    const marker = readMarker(dir, 11);
    expect(marker.state).toBe("failed");
    expect(marker.error_log).toContain("docker tag");
    expect(marker.error_log).toContain("no such image");
    expect(marker.rollback_error).toBeUndefined();

    const calls = readDockerLog(stubs);
    expect(calls.some((l) => l.startsWith("compose "))).toBe(false);
  });
});

describe("respawner entrypoint apply: up failure → rollback", () => {
  test("up fails → rollback succeeds → marker 'rolled_back' with original error preserved", async () => {
    const dir = newTestDir();
    const stubs = newTestDir();
    writeContext(dir, 2);

    const upCounter = join(dir, ".up-count");
    writeFileSync(upCounter, "0");
    writeStubs(stubs, {
      docker: `case "$1" in
  version) exit 0 ;;
  pull) exit 0 ;;
  tag) exit 0 ;;
  compose)
    verb=""
    for a in "$@"; do
      case "$a" in pull|up|version) verb="$a" ;; esac
    done
    case "$verb" in
      up)
        n=$(cat ${upCounter} 2>/dev/null || echo 0); n=$((n+1)); echo $n > ${upCounter}
        if [ $n = 1 ]; then
          echo "Error response from daemon: image manifest mismatch" >&2
          exit 1
        fi
        exit 0
        ;;
    esac
    exit 0
    ;;
  *) exit 0 ;;
esac`,

      curl: `exit 0`,
    });
    const r = await runApply({ dataDir: dir, stubsDir: stubs, auditId: 2, shrinkTimeouts: true });
    expect(r.exitCode).toBe(0);

    const marker = readMarker(dir, 2);
    expect(marker.state).toBe("rolled_back");
    expect(marker.error_log).toContain("compose up failed");
    expect(marker.error_log).toContain("manifest mismatch");
    expect(marker.rollback_error).toBeUndefined();

    expect(existsSync(join(dir, ".update-rollback-2.yml"))).toBe(false);
    expect(existsSync(join(dir, ".update-override-2.yml"))).toBe(false);
    expect(listJunk(dir)).toEqual([]);
  });
});

describe("respawner entrypoint apply: up failure → rollback also fails", () => {
  test("up fails AND rollback up fails → marker 'rollback_failed' with BOTH errors", async () => {
    const dir = newTestDir();
    const stubs = newTestDir();
    writeContext(dir, 3);

    const upCounter = join(dir, ".up-count");
    writeFileSync(upCounter, "0");
    writeStubs(stubs, {
      docker: `case "$1" in
  version) exit 0 ;;
  pull) exit 0 ;;
  tag) exit 0 ;;
  compose)
    verb=""
    for a in "$@"; do case "$a" in pull|up|version) verb="$a" ;; esac; done
    case "$verb" in
      up)
        n=$(cat ${upCounter} 2>/dev/null || echo 0); n=$((n+1)); echo $n > ${upCounter}
        if [ $n = 1 ]; then
          echo "Error response from daemon: original up failure" >&2
          exit 1
        fi
        echo "Error response from daemon: latest tag not found locally" >&2
        exit 1
        ;;
    esac
    exit 0
    ;;
  *) exit 0 ;;
esac`,
    });
    const r = await runApply({ dataDir: dir, stubsDir: stubs, auditId: 3, shrinkTimeouts: true });
    expect(r.exitCode).toBe(1);

    const marker = readMarker(dir, 3);
    expect(marker.state).toBe("rollback_failed");
    expect(marker.error_log).toContain("original up failure");
    expect(marker.rollback_error).toContain("rollback compose up failed");
    expect(marker.rollback_error).toContain("latest tag not found");
  });
});

describe("respawner entrypoint apply: health failure → rollback", () => {
  test("up succeeds but health never passes → rollback succeeds → marker 'rolled_back'", async () => {
    const dir = newTestDir();
    const stubs = newTestDir();
    writeContext(dir, 4);

    const counter = join(dir, ".curl-count");
    writeFileSync(counter, "0");
    writeStubs(stubs, {
      docker: `case "$1" in
  version) exit 0 ;;
  compose) exit 0 ;;
  tag) exit 0 ;;
  *) exit 0 ;;
esac`,

      curl: `n=$(cat ${counter} 2>/dev/null || echo 0); n=$((n+1)); echo $n > ${counter}
if [ $n -le 3 ]; then exit 22; fi
exit 0`,
    });
    const r = await runApply({ dataDir: dir, stubsDir: stubs, auditId: 4, shrinkTimeouts: true });
    expect(r.exitCode).toBe(0);

    const marker = readMarker(dir, 4);
    expect(marker.state).toBe("rolled_back");
    expect(marker.error_log).toContain("health check did not pass");
    expect(marker.rollback_error).toBeUndefined();
  }, 15_000);
});

describe("respawner entrypoint apply: prev_image_id missing or invalid", () => {
  test("up fails AND prev_image_id is empty → marker 'failed' (cannot rollback to nothing)", async () => {
    const dir = newTestDir();
    const stubs = newTestDir();
    writeContext(dir, 5, { prev_image_id: null });

    writeStubs(stubs, {
      docker: `case "$1" in
  version) exit 0 ;;
  pull) exit 0 ;;
  tag)
    case "$2" in
      ghcr.io/caiopizzol/moor@*) exit 0 ;;
      *)
        echo "[stub] unexpected rollback docker tag with no prev_image_id: $2" >&2
        exit 99
        ;;
    esac
    ;;
  compose)
    verb=""
    for a in "$@"; do case "$a" in pull|up|version) verb="$a" ;; esac; done
    case "$verb" in
      up) echo "up failure" >&2; exit 1 ;;
    esac
    exit 0
    ;;
  *) exit 0 ;;
esac`,
    });
    const r = await runApply({ dataDir: dir, stubsDir: stubs, auditId: 5, shrinkTimeouts: true });
    expect(r.exitCode).toBe(1);

    const marker = readMarker(dir, 5);
    expect(marker.state).toBe("failed");
    expect(marker.error_log).toContain("cannot rollback");
    expect(marker.error_log).toContain("up failure");
    expect(marker.rollback_error).toBeUndefined();
  });

  test("up fails AND prev_image_id is malformed (no sha256: prefix) → marker 'failed'", async () => {
    const dir = newTestDir();
    const stubs = newTestDir();
    writeContext(dir, 6, { prev_image_id: "garbage" });
    writeStubs(stubs, {
      docker: `case "$1" in
  version) exit 0 ;;
  pull) exit 0 ;;
  tag) exit 0 ;;
  compose)
    verb=""
    for a in "$@"; do case "$a" in pull|up) verb="$a" ;; esac; done
    case "$verb" in
      up) echo up-fail >&2; exit 1 ;;
    esac
    exit 0
    ;;
  *) exit 0 ;;
esac`,
    });
    const r = await runApply({ dataDir: dir, stubsDir: stubs, auditId: 6, shrinkTimeouts: true });
    expect(r.exitCode).toBe(1);
    const marker = readMarker(dir, 6);
    expect(marker.state).toBe("failed");
    expect(marker.error_log).toContain("cannot rollback");
    expect(marker.error_log).toContain("garbage");
  });
});

describe("respawner entrypoint apply: happy path success (#105)", () => {
  test("docker pull + tag + compose up + health pass → marker 'success', operator -f stack only, --pull never present", async () => {
    const dir = newTestDir();
    const stubs = newTestDir();
    const digest = `sha256:${"d".repeat(64)}`;
    writeContext(dir, 7, {
      target_digest: digest,

      config_files: ["/root/moor/docker-compose.yml", "/root/moor/docker-compose.override.yml"],
    });
    writeStubs(stubs, { curl: `exit 0` });
    const r = await runApply({ dataDir: dir, stubsDir: stubs, auditId: 7, shrinkTimeouts: true });
    expect(r.exitCode).toBe(0);

    const marker = readMarker(dir, 7);
    expect(marker.state).toBe("success");
    expect(marker.error_log).toBeUndefined();
    expect(marker.rollback_error).toBeUndefined();

    const dockerCalls = readDockerLog(stubs);

    const pullCall = dockerCalls.find((l) => l.startsWith("pull "));
    expect(pullCall).toBe(`pull ghcr.io/caiopizzol/moor@${digest}`);
    const tagCall = dockerCalls.find((l) => l.startsWith("tag "));
    expect(tagCall).toBe(`tag ghcr.io/caiopizzol/moor@${digest} ghcr.io/caiopizzol/moor:latest`);

    const upCall = dockerCalls.find((l) => l.includes(" up "));
    expect(upCall).toBeDefined();
    expect(upCall).toContain("-f /root/moor/docker-compose.yml");
    expect(upCall).toContain("-f /root/moor/docker-compose.override.yml");
    expect(upCall).toContain("--pull never");
    expect(upCall).not.toContain(".update-override-");
    expect(upCall).not.toContain(".update-rollback-");
    expect(upCall).not.toContain("/app/data/");
    expect(upCall).not.toContain(`${dir}/.update-`);

    expect(existsSync(join(dir, ".update-rollback-7.yml"))).toBe(false);
    expect(existsSync(join(dir, ".update-override-7.yml"))).toBe(false);
    expect(listJunk(dir)).toEqual([]);
  });
});

describe("respawner entrypoint apply: -f stack on rollback path (#105)", () => {
  test("BOTH apply and rollback compose up use operator-only -f stack with --pull never; no moor-generated -f appended", async () => {
    const dir = newTestDir();
    const stubs = newTestDir();
    writeContext(dir, 9, {
      config_files: ["/root/moor/docker-compose.yml", "/root/moor/docker-compose.override.yml"],
    });

    const upCounter = join(dir, ".up-count");
    writeFileSync(upCounter, "0");
    writeStubs(stubs, {
      docker: `case "$1" in
  version) exit 0 ;;
  pull) exit 0 ;;
  tag) exit 0 ;;
  compose)
    verb=""
    for a in "$@"; do case "$a" in pull|up|version) verb="$a" ;; esac; done
    case "$verb" in
      up)
        n=$(cat ${upCounter} 2>/dev/null || echo 0); n=$((n+1)); echo $n > ${upCounter}
        if [ $n = 1 ]; then echo "apply up failure" >&2; exit 1; fi
        exit 0
        ;;
    esac
    exit 0
    ;;
  *) exit 0 ;;
esac`,
      curl: `exit 0`,
    });
    const r = await runApply({ dataDir: dir, stubsDir: stubs, auditId: 9, shrinkTimeouts: true });
    expect(r.exitCode).toBe(0);
    expect(readMarker(dir, 9).state).toBe("rolled_back");

    const dockerCalls = readDockerLog(stubs);
    const upCalls = dockerCalls.filter((l) => l.includes(" up "));
    expect(upCalls.length).toBe(2);

    for (const upCall of upCalls) {
      expect(upCall).toContain("-f /root/moor/docker-compose.yml");
      expect(upCall).toContain("-f /root/moor/docker-compose.override.yml");
      expect(upCall).toContain("--pull never");
      expect(upCall).not.toContain(".update-override-");
      expect(upCall).not.toContain(".update-rollback-");
      expect(upCall).not.toContain(`${dir}/.update-`);
    }

    const tagCalls = dockerCalls.filter((l) => l.startsWith("tag "));
    expect(tagCalls.length).toBe(2);
    expect(tagCalls[0]).toMatch(/^tag ghcr\.io\/caiopizzol\/moor@sha256:/);
    expect(tagCalls[1]).toMatch(/^tag sha256:/);
    expect(tagCalls[1]).toContain("ghcr.io/caiopizzol/moor:latest");

    expect(existsSync(join(dir, ".update-rollback-9.yml"))).toBe(false);
    expect(existsSync(join(dir, ".update-override-9.yml"))).toBe(false);
  });
});

describe("respawner entrypoint apply: tag failure during rollback (#105)", () => {
  test("rollback's docker tag fails → marker 'rollback_failed' with tag error in rollback_error", async () => {
    const dir = newTestDir();
    const stubs = newTestDir();
    writeContext(dir, 8);

    writeStubs(stubs, {
      docker: `case "$1" in
  version) exit 0 ;;
  pull) exit 0 ;;
  tag)
    case "$2" in
      ghcr.io/caiopizzol/moor@*) exit 0 ;;
      sha256:*)
        echo "Error: no such image" >&2
        exit 1
        ;;
      *)
        echo "[stub] unexpected tag arg: $2" >&2
        exit 99
        ;;
    esac
    ;;
  compose)
    verb=""
    for a in "$@"; do case "$a" in pull|up) verb="$a" ;; esac; done
    case "$verb" in
      up) echo up-fail >&2; exit 1 ;;
    esac
    exit 0
    ;;
  *) exit 0 ;;
esac`,
    });
    const r = await runApply({ dataDir: dir, stubsDir: stubs, auditId: 8, shrinkTimeouts: true });
    expect(r.exitCode).toBe(1);
    const marker = readMarker(dir, 8);
    expect(marker.state).toBe("rollback_failed");
    expect(marker.error_log).toContain("up-fail");
    expect(marker.rollback_error).toContain("docker tag failed");
    expect(marker.rollback_error).toContain("no such image");
  });
});
