process.env.MOOR_DB_PATH = ":memory:";

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

const { default: db } = await import("./db");
const { disableDrain, getDrainState } = await import("./drain");
const { hasInProgressAudit, listAudit } = await import("./update-audit");
const {
  TARGET_DIGEST_RE,
  applyUpdate,
  buildUpdateContextJson,
  contextFilePath,
  isValidDigest,
  isValidServiceName,
  realLaunchRespawner,
} = await import("./update-apply");

import type { DiscoveryResult, MountRecord } from "./compose-context";
import type { UpdateStatusResponse } from "./update-status";

const VALID_DIGEST = `sha256:${"a".repeat(64)}`;
const OTHER_DIGEST = `sha256:${"b".repeat(64)}`;
type LaunchOptions = { respawner_image: string; audit_id: number };

function errorReason(error: unknown): string {
  if (
    typeof error !== "object" ||
    error === null ||
    !("reason" in error) ||
    typeof error.reason !== "string"
  ) {
    throw new Error("expected error reason");
  }
  return error.reason;
}

function reset() {
  db.query("DELETE FROM update_audit").run();
  disableDrain();
}

describe("#80 PR #4 isValidDigest", () => {
  test("accepts sha256:<64 hex>", () => {
    expect(isValidDigest(VALID_DIGEST)).toBe(true);
    expect(TARGET_DIGEST_RE.test(VALID_DIGEST)).toBe(true);
  });
  test("rejects wrong prefix, wrong length, uppercase, or whitespace", () => {
    expect(isValidDigest(`md5:${"a".repeat(64)}`)).toBe(false);
    expect(isValidDigest(`sha256:${"a".repeat(63)}`)).toBe(false);
    expect(isValidDigest(`sha256:${"a".repeat(65)}`)).toBe(false);
    expect(isValidDigest(`sha256:${"A".repeat(64)}`)).toBe(false);
    expect(isValidDigest(` ${VALID_DIGEST}`)).toBe(false);
    expect(isValidDigest(null)).toBe(false);
    expect(isValidDigest(undefined)).toBe(false);
  });
});

describe("#80 PR #4 isValidServiceName", () => {
  test("accepts alphanumeric + underscore + hyphen", () => {
    expect(isValidServiceName("moor")).toBe(true);
    expect(isValidServiceName("moor-api")).toBe(true);
    expect(isValidServiceName("moor_api")).toBe(true);
    expect(isValidServiceName("API42")).toBe(true);
  });
  test("rejects names with spaces, slashes, dots, or YAML metacharacters", () => {
    expect(isValidServiceName("moor api")).toBe(false);
    expect(isValidServiceName("moor/api")).toBe(false);
    expect(isValidServiceName("moor.api")).toBe(false);
    expect(isValidServiceName("moor:api")).toBe(false);
    expect(isValidServiceName('moor"')).toBe(false);
    expect(isValidServiceName("")).toBe(false);
  });
});

describe("#80 PR #4 buildUpdateContextJson", () => {
  test("round-trips through JSON.parse with the same shape", () => {
    const ctx = {
      audit_id: 7,
      target_digest: VALID_DIGEST,
      prev_image_id: "sha256:cafef00d",
      service: "moor",
      working_dir: "/root/moor",
      config_files: ["/root/moor/docker-compose.yml"],
      data_mount: {
        type: "volume" as const,
        name: "moor_moor-data",
        source: "/var/lib/docker/volumes/moor_moor-data/_data",
        destination: "/app/data",
      } satisfies MountRecord,
      network: "moor_default",
    };
    const parsed: unknown = JSON.parse(buildUpdateContextJson(ctx));
    expect(parsed).toEqual(ctx);
  });
});

describe("realLaunchRespawner create response", () => {
  for (const [label, created] of [
    ["a missing", {}],
    ["an empty", { Id: "" }],
  ] as const) {
    test(`rejects ${label} container Id before starting`, async () => {
      const paths: string[] = [];
      const handler = async (input: string | URL | Request): Promise<Response> => {
        const url = new URL(input instanceof Request ? input.url : input);
        paths.push(url.pathname);
        if (url.pathname === "/v1.44/images/create") return new Response("");
        if (url.pathname === "/v1.44/containers/create") return Response.json(created);
        return new Response("unexpected", { status: 500 });
      };
      const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
        Object.assign(handler, { preconnect: () => {} }),
      );
      try {
        const launch = realLaunchRespawner({
          audit_id: 9,
          respawner_image: "moor:respawner",
          working_dir: "/root/moor",
          data_mount: { type: "bind", source: "/srv/moor", destination: "/app/data" },
          network: "moor_default",
        });

        const error = await launch.then(
          () => null,
          (e: unknown) => e,
        );
        expect(error instanceof Error ? error.message : error).toBe(
          "create moor-respawner-9: Docker response missing string field Id",
        );
        expect(paths).toEqual(["/v1.44/images/create", "/v1.44/containers/create"]);
      } finally {
        fetchSpy.mockRestore();
      }
    });
  }
});

describe("#80 PR #4 file-path helpers", () => {
  test("contextFilePath uses the documented basename", () => {
    expect(contextFilePath("/app/data", 42)).toBe("/app/data/.update-context-42.json");
  });
});

function makeDeps(overrides: Record<string, unknown> = {}) {
  const goodStatus: UpdateStatusResponse = {
    current: {
      version: "0.39.0",
      image_id: "sha256:img",
      repo_digest: VALID_DIGEST,
      started_at: "",
    },
    available: {
      latest_tag: "latest",
      latest_digest: OTHER_DIGEST,
      update_available: true,
      registry_error: null,
    },
    active_work: { builds_in_flight: 0, execs_in_flight: 0, crons_in_flight: 0, terminals_open: 0 },
    db_backup: { last_backup_at: null, age_seconds: null, location: null },
    safe_to_update: true,
    unsafe_reasons: [],
    recommended_command: "",
  };
  const goodContext: DiscoveryResult = {
    ok: true,
    context: {
      labels: {
        project: "moor",
        service: "moor",
        working_dir: "/root/moor",
        config_files: ["/root/moor/docker-compose.yml"],
      },
      data_mount: {
        type: "volume",
        name: "moor_moor-data",
        source: "/var/lib/docker/volumes/moor_moor-data/_data",
        destination: "/app/data",
      },
      default_network: "moor_default",
    },
  };

  const writes: { path: string; content: string }[] = [];
  const launches: LaunchOptions[] = [];

  const base = {
    getStatus: async () => goodStatus,
    discoverContext: async () => goodContext,
    getCurrentImage: async () => ({
      image_id: "sha256:img",
      repo_digest: VALID_DIGEST,
      started_at: "",
    }),
    takeBackup: async (_dir: string) => ({ path: "/tmp/fake-backup" }),
    writeFile: (path: string, content: string) => {
      writes.push({ path, content });
    },
    launchRespawner: async (opts: LaunchOptions) => {
      launches.push(opts);
    },
    resolveDataDir: () => "/app/data",
    runningVersion: () => "0.39.0",
  };

  return { deps: { ...base, ...overrides }, writes, launches };
}

describe("update-apply: unsafe reason categories (default-deny contract)", () => {
  beforeEach(reset);
  afterEach(reset);

  test("every active-work reason is refused as active work, not as unknown", async () => {
    for (const reason of [
      "2 build/pull in flight",
      "1 async exec in flight",
      "3 cron run in flight",
      "5 project terminal(s) open",
    ]) {
      const { deps } = makeDeps({
        getStatus: async () => ({
          ...(await makeDeps().deps.getStatus()),
          unsafe_reasons: [reason],
        }),
      });
      const r = await applyUpdate({}, deps);
      expect(r.ok ? "accepted" : r.error.code).toBe("preflight_failed");
      expect(r.ok ? "accepted" : errorReason(r.error)).toContain("active work in flight");
    }
  });

  test("every backup reason is accepted", async () => {
    for (const reason of [
      "no recent DB backup (run moor server backup or set MOOR_DB_BACKUP_INTERVAL_HOURS; see #90)",
      "last backup 73h ago (older than 24h)",
    ]) {
      reset();
      const { deps } = makeDeps({
        getStatus: async () => ({
          ...(await makeDeps().deps.getStatus()),
          unsafe_reasons: [reason],
        }),
      });
      expect((await applyUpdate({}, deps)).ok).toBe(true);
    }
  });
});

describe("#80 PR #4 applyUpdate — preflight refusals", () => {
  beforeEach(reset);
  afterEach(reset);

  test("active work + no bypass → preflight_failed, NO audit row inserted, NO drain", async () => {
    const { deps } = makeDeps({
      getStatus: async () => ({
        ...(await makeDeps().deps.getStatus()),
        active_work: {
          builds_in_flight: 1,
          execs_in_flight: 0,
          crons_in_flight: 0,
          terminals_open: 0,
        },
        unsafe_reasons: ["1 build/pull in flight"],
      }),
    });
    const r = await applyUpdate({}, deps);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.code).toBe("preflight_failed");
    expect(errorReason(r.error)).toContain("1 build/pull in flight");
    expect(listAudit().length).toBe(0);
    expect(getDrainState().enabled).toBe(false);
  });

  test("unknown unsafe_reason → preflight_failed even with no bypass set", async () => {
    const { deps } = makeDeps({
      getStatus: async () => {
        const base = await makeDeps().deps.getStatus();
        return { ...base, unsafe_reasons: ["disk pressure too high"] };
      },
    });
    const r = await applyUpdate({}, deps);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.code).toBe("preflight_failed");
    expect(errorReason(r.error)).toContain("unsafe_reasons not in");
    expect(errorReason(r.error)).toContain("disk pressure too high");
    expect(listAudit().length).toBe(0);
  });

  test("unknown unsafe_reason → still refused even with bypass:['active_work']", async () => {
    const { deps } = makeDeps({
      getStatus: async () => {
        const base = await makeDeps().deps.getStatus();
        return { ...base, unsafe_reasons: ["disk pressure too high"] };
      },
    });
    const r = await applyUpdate({ bypass: ["active_work"] }, deps);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.code).toBe("preflight_failed");
  });

  test("backup-only unsafe_reason → silently accepted (fresh backup will satisfy)", async () => {
    const { deps, launches } = makeDeps({
      getStatus: async () => {
        const base = await makeDeps().deps.getStatus();
        return {
          ...base,
          unsafe_reasons: ["last backup 50h ago (older than 24h)"],
        };
      },
    });
    const r = await applyUpdate({}, deps);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(launches.length).toBe(1);
  });

  test("mixed: active_work + unknown → refused on unknown (more conservative wins)", async () => {
    const { deps } = makeDeps({
      getStatus: async () => {
        const base = await makeDeps().deps.getStatus();
        return {
          ...base,
          unsafe_reasons: ["1 build/pull in flight", "disk pressure too high"],
        };
      },
    });
    const r = await applyUpdate({ bypass: ["active_work"] }, deps);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(errorReason(r.error)).toContain("disk pressure too high");
  });

  test("active work + bypass:['active_work'] → proceeds to insert audit", async () => {
    const { deps, launches } = makeDeps({
      getStatus: async () => ({
        ...(await makeDeps().deps.getStatus()),
        active_work: {
          builds_in_flight: 1,
          execs_in_flight: 0,
          crons_in_flight: 0,
          terminals_open: 0,
        },

        unsafe_reasons: ["1 build/pull in flight"],
      }),
    });

    let callCount = 0;
    deps.getStatus = async () => {
      callCount++;
      const base = await makeDeps().deps.getStatus();
      return callCount === 1
        ? {
            ...base,
            active_work: {
              builds_in_flight: 1,
              execs_in_flight: 0,
              crons_in_flight: 0,
              terminals_open: 0,
            },
            unsafe_reasons: ["1 build/pull in flight"],
          }
        : base;
    };
    const r = await applyUpdate({ bypass: ["active_work"] }, deps);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(launches.length).toBe(1);
  });

  test("update_available=null + no bypass → preflight_failed with registry hint", async () => {
    const { deps } = makeDeps({
      getStatus: async () => {
        const base = await makeDeps().deps.getStatus();
        return {
          ...base,
          available: {
            ...base.available,
            latest_digest: null,
            update_available: null,
            registry_error: "ECONNREFUSED",
          },
        };
      },
    });
    const r = await applyUpdate({}, deps);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.code).toBe("preflight_failed");
    expect(listAudit().length).toBe(0);
  });

  test("update_available=false (already latest) without explicit target_digest → refused (no-op apply)", async () => {
    const { deps } = makeDeps({
      getStatus: async () => {
        const base = await makeDeps().deps.getStatus();
        return {
          ...base,

          available: {
            ...base.available,
            latest_digest: VALID_DIGEST,
            update_available: false,
          },
          current: { ...base.current, repo_digest: VALID_DIGEST },
        };
      },
    });
    const r = await applyUpdate({}, deps);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.code).toBe("preflight_failed");
    expect(errorReason(r.error)).toContain("already on the latest digest");
    expect(errorReason(r.error)).toContain("moor server update apply --target-digest");
    expect(listAudit().length).toBe(0);
  });

  test("update_available=false WITH explicit target_digest → proceeds (intentional re-apply)", async () => {
    const { deps, launches } = makeDeps({
      getStatus: async () => {
        const base = await makeDeps().deps.getStatus();
        return {
          ...base,
          available: {
            ...base.available,
            latest_digest: VALID_DIGEST,
            update_available: false,
          },
          current: { ...base.current, repo_digest: VALID_DIGEST },
        };
      },
    });
    const r = await applyUpdate({ target_digest: VALID_DIGEST }, deps);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(launches.length).toBe(1);
  });

  test("update_available=null + bypass without explicit target_digest → still refused (no digest to pin)", async () => {
    const { deps } = makeDeps({
      getStatus: async () => {
        const base = await makeDeps().deps.getStatus();
        return {
          ...base,
          available: {
            ...base.available,
            latest_digest: null,
            update_available: null,
            registry_error: null,
          },
        };
      },
    });
    const r = await applyUpdate({ bypass: ["unknown_digest"] }, deps);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.code).toBe("preflight_failed");
    expect(errorReason(r.error)).toContain("target_digest");
  });
});

describe("#80 PR #4 applyUpdate — discovery + image-inspect refusals", () => {
  beforeEach(reset);
  afterEach(reset);

  test("context_failed when labels are missing", async () => {
    const { deps } = makeDeps({
      discoverContext: async () =>
        ({
          ok: false,
          error: { reason: "missing_labels", message: "no labels" },
        }) satisfies DiscoveryResult,
    });
    const r = await applyUpdate({}, deps);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.code).toBe("context_failed");
    expect(listAudit().length).toBe(0);
  });

  test("current_image_unknown when self-inspect returns no image_id", async () => {
    const { deps } = makeDeps({
      getCurrentImage: async () => ({ image_id: null, repo_digest: null, started_at: "" }),
    });
    const r = await applyUpdate({}, deps);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.code).toBe("current_image_unknown");
    expect(listAudit().length).toBe(0);
  });
});

describe("#80 PR #4 applyUpdate — concurrency + race", () => {
  beforeEach(reset);
  afterEach(reset);

  test("hasInProgressAudit blocks a second apply", async () => {
    const { deps } = makeDeps();
    const r1 = await applyUpdate({}, deps);
    expect(r1.ok).toBe(true);

    const r2 = await applyUpdate({}, deps);
    expect(r2.ok).toBe(false);
    if (r2.ok) return;
    expect(r2.error.code).toBe("already_in_progress");
  });

  test("race_active_work: re-check after drain sees active work → 'failed' + drain cleared", async () => {
    let callCount = 0;
    const { deps } = makeDeps({
      getStatus: async () => {
        callCount++;
        const base = await makeDeps().deps.getStatus();

        if (callCount === 1) return base;
        return {
          ...base,
          active_work: {
            builds_in_flight: 2,
            execs_in_flight: 0,
            crons_in_flight: 0,
            terminals_open: 0,
          },
        };
      },
    });
    const r = await applyUpdate({}, deps);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.code).toBe("race_active_work");

    const rows = listAudit();
    expect(rows.length).toBe(1);
    const [row] = rows;
    if (!row) throw new Error("expected an audit row");
    expect(row.state).toBe("failed");
    expect(row.error_log).toContain("race");
    expect(getDrainState().enabled).toBe(false);
  });
});

describe("#80 PR #4 applyUpdate — backup + launch failure paths", () => {
  beforeEach(reset);
  afterEach(reset);

  test("backup throws → 'failed' + drain cleared + audit row carries reason", async () => {
    const { deps, launches } = makeDeps({
      takeBackup: async () => {
        throw new Error("disk full");
      },
    });
    const r = await applyUpdate({}, deps);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.code).toBe("backup_failed");
    expect(launches.length).toBe(0);

    const rows = listAudit();
    expect(rows.length).toBe(1);
    const [row] = rows;
    if (!row) throw new Error("expected an audit row");
    expect(row.state).toBe("failed");
    expect(row.error_log).toContain("disk full");
    expect(row.backup_path).toBeNull();
    expect(getDrainState().enabled).toBe(false);
  });

  test("launcher throws → 'failed' + drain cleared + backup_path was set first", async () => {
    const { deps, writes } = makeDeps({
      launchRespawner: async () => {
        throw new Error("pull manifest unknown");
      },
    });
    const r = await applyUpdate({}, deps);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.code).toBe("respawner_launch_failed");

    const [row] = listAudit();
    if (!row) throw new Error("expected an audit row");
    expect(row.state).toBe("failed");
    expect(row.error_log).toContain("pull manifest unknown");
    expect(row.backup_path).toBe("/tmp/fake-backup");
    expect(getDrainState().enabled).toBe(false);

    expect(writes.some((w) => w.path.includes(".update-context-"))).toBe(true);
    expect(writes.some((w) => w.path.includes(".update-override-"))).toBe(false);
  });
});

describe("#80 PR #4 applyUpdate — happy path", () => {
  beforeEach(reset);
  afterEach(reset);

  test("ok: returns audit_id; audit in_progress; drain enabled WITHOUT clear_after_version; files + launcher", async () => {
    const { deps, writes, launches } = makeDeps();
    const r = await applyUpdate({}, deps);

    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const auditId = r.audit_id;

    const [row] = listAudit();
    if (!row) throw new Error("expected an audit row");
    expect(row.id).toBe(auditId);
    expect(row.state).toBe("in_progress");
    expect(row.from_digest).toBe(VALID_DIGEST);
    expect(row.to_digest).toBe(OTHER_DIGEST);
    expect(row.prev_image_id).toBe("sha256:img");
    expect(row.backup_path).toBe("/tmp/fake-backup");

    const drain = getDrainState();
    expect(drain.enabled).toBe(true);
    expect(drain.reason).toContain(String(auditId));
    expect(drain.clear_after_version).toBeNull();

    const ctxFile = writes.find((w) => w.path.endsWith(`.update-context-${auditId}.json`));
    expect(ctxFile).toBeDefined();
    if (!ctxFile) throw new Error("expected context file");
    const ctxParsed: unknown = JSON.parse(ctxFile.content);
    if (!isRecord(ctxParsed)) throw new Error("expected context object");
    expect(ctxParsed.audit_id).toBe(auditId);
    expect(ctxParsed.target_digest).toBe(OTHER_DIGEST);
    expect(ctxParsed.service).toBe("moor");
    expect(ctxParsed.network).toBe("moor_default");

    expect(writes.some((w) => w.path.includes(".update-override-"))).toBe(false);
    expect(writes.some((w) => w.path.includes(".update-rollback-"))).toBe(false);

    expect(writes.length).toBe(1);

    expect(launches.length).toBe(1);
    const launchOpts = launches[0];
    if (!launchOpts) throw new Error("expected respawner launch");
    expect(launchOpts.respawner_image).toBe("ghcr.io/caiopizzol/moor-respawner:0.39.0");
    expect(launchOpts.audit_id).toBe(auditId);

    expect(hasInProgressAudit()).toBe(true);
  });

  test("explicit target_digest overrides registry latest (carried into context, not an override file)", async () => {
    const explicit = `sha256:${"c".repeat(64)}`;
    const { deps, writes } = makeDeps();
    const r = await applyUpdate({ target_digest: explicit }, deps);
    expect(r.ok).toBe(true);

    const ctxFile = writes.find((w) => w.path.includes(".update-context-"));
    expect(ctxFile).toBeDefined();
    if (!ctxFile) throw new Error("expected context file");
    const ctxParsed: unknown = JSON.parse(ctxFile.content);
    if (!isRecord(ctxParsed)) throw new Error("expected context object");
    expect(ctxParsed.target_digest).toBe(explicit);
    expect(writes.some((w) => w.path.includes(".update-override-"))).toBe(false);
  });
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
