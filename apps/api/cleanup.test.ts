process.env.MOOR_DB_PATH = ":memory:";

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { ExecuteCandidate } from "./cleanup";

const { default: db, requireRow } = await import("./db");
const {
  executeCleanup,
  summarizeBuildCachePlan,
  summarizeDanglingImagesPlan,
  validateExecuteCandidates,
  validateScope,
} = await import("./cleanup");

describe("#54 validateScope", () => {
  test("defaults to the full v1 scope when undefined", () => {
    const v = validateScope(undefined);
    expect(v.ok).toBe(true);
    if (v.ok) expect(v.value).toEqual(["build_cache", "dangling_image"]);
  });

  test("accepts a subset and de-duplicates", () => {
    const v = validateScope(["dangling_image", "dangling_image"]);
    expect(v.ok).toBe(true);
    if (v.ok) expect(v.value).toEqual(["dangling_image"]);
  });

  test("empty array falls back to default scope (not 'do nothing')", () => {
    const v = validateScope([]);
    expect(v.ok).toBe(true);
    if (v.ok) expect(v.value).toEqual(["build_cache", "dangling_image"]);
  });

  test("rejects unknown scope tokens — v2 categories should not slip in", () => {
    const v = validateScope(["orphan_moor_volume"]);
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.error).toContain("v1 supports");
  });
});

describe("#54 validateExecuteCandidates — strips caller metadata to identifiers", () => {
  test("keeps category + id; drops reclaimable_bytes, label, etc.", () => {
    const v = validateExecuteCandidates([
      { category: "build_cache", reclaimable_bytes: 999_999, label: "caution" },
      { category: "dangling_image", id: "sha256:abc", reclaimable_bytes: 123, repo_tags: ["x"] },
    ]);
    expect(v.ok).toBe(true);
    if (v.ok) {
      expect(v.value).toEqual([
        { category: "build_cache" },
        { category: "dangling_image", id: "sha256:abc" },
      ]);
    }
  });

  test("rejects dangling_image without id", () => {
    const v = validateExecuteCandidates([{ category: "dangling_image" }]);
    expect(v.ok).toBe(false);
  });

  test("rejects unknown category", () => {
    const v = validateExecuteCandidates([{ category: "orphan_moor_volume", docker_name: "x" }]);
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.error).toContain("unknown candidate category");
  });

  test("rejects non-array input", () => {
    expect(validateExecuteCandidates(null).ok).toBe(false);
    expect(validateExecuteCandidates({}).ok).toBe(false);
    expect(validateExecuteCandidates("nope").ok).toBe(false);
  });

  test("rejects empty array — no silent no-op audit row", () => {
    const v = validateExecuteCandidates([]);
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.error).toContain("must not be empty");
  });
});

describe("#54 summarizeBuildCachePlan", () => {
  test("returns one row with reclaimable bytes when there's something to free", () => {
    const row = summarizeBuildCachePlan({
      BuildCache: [
        { ID: "a", Size: 1000, InUse: true, Shared: false },
        { ID: "b", Size: 500, InUse: false, Shared: false },
        { ID: "c", Size: 250, InUse: false, Shared: true },
      ],
    });
    expect(row).not.toBeNull();
    if (!row) return;
    expect(row.category).toBe("build_cache");
    expect(row.reclaimable_bytes).toBe(500);
    expect(row.label).toBe("caution");
  });

  test("returns null when there's nothing safely reclaimable — no useless candidate", () => {
    const row = summarizeBuildCachePlan({
      BuildCache: [{ ID: "a", Size: 1000, InUse: true, Shared: false }],
    });
    expect(row).toBeNull();
  });
});

describe("#54 summarizeDanglingImagesPlan", () => {
  test("emits one safe candidate per image with unique-bytes reclaimable", () => {
    const out = summarizeDanglingImagesPlan([
      { Id: "sha256:a", Size: 1000, SharedSize: 200, RepoTags: ["<none>:<none>"] },
      { Id: "sha256:b", Size: 500, SharedSize: 100, RepoTags: null },
    ]);
    expect(out).toHaveLength(2);
    expect(out[0]).toEqual({
      category: "dangling_image",
      id: "sha256:a",
      reclaimable_bytes: 800,
      repo_tags: ["<none>:<none>"],
      label: "safe",
    });
    const second = out[1];
    if (!second) throw new Error("expected a second candidate");
    expect(second.category).toBe("dangling_image");
    if (second.category !== "dangling_image") throw new Error("unreachable");
    expect(second.repo_tags).toEqual([]);
  });

  test("skips images with zero unique bytes — no candidate the caller can't free", () => {
    const out = summarizeDanglingImagesPlan([
      { Id: "sha256:c", Size: 300, SharedSize: 300, RepoTags: null },
    ]);
    expect(out).toHaveLength(0);
  });

  test("excludes images referenced by any container — avoids predictable 409 at execute time", () => {
    const inUse = new Set<string>(["sha256:b"]);
    const out = summarizeDanglingImagesPlan(
      [
        { Id: "sha256:a", Size: 1000, SharedSize: 100, RepoTags: null },
        { Id: "sha256:b", Size: 500, SharedSize: 100, RepoTags: null },
        { Id: "sha256:c", Size: 800, SharedSize: 100, RepoTags: null },
      ],
      inUse,
    );
    expect(out.map((c) => c.category === "dangling_image" && c.id)).toEqual([
      "sha256:a",
      "sha256:c",
    ]);
  });

  test("empty in-use set keeps the prior behavior — no images excluded", () => {
    const out = summarizeDanglingImagesPlan([
      { Id: "sha256:a", Size: 1000, SharedSize: 100, RepoTags: null },
    ]);
    expect(out).toHaveLength(1);
  });
});

describe("#54 cleanup_audit table exists and is writable", () => {
  beforeEach(() => {
    db.query("DELETE FROM cleanup_audit").run();
  });

  test("schema accepts the audit shape executeCleanup writes", () => {
    db.query(
      "INSERT INTO cleanup_audit (candidates_json, results_json, reclaimed_bytes) VALUES (?, ?, ?)",
    ).run("[]", "[]", 0);
    const row = requireRow(
      db
        .query<
          {
            id: number;
            candidates_json: string;
            reclaimed_bytes: number;
            executed_at: string;
          },
          import("bun:sqlite").SQLQueryBindings[]
        >("SELECT * FROM cleanup_audit LIMIT 1")
        .get(),
    );
    expect(row.id).toBeGreaterThan(0);
    expect(row.candidates_json).toBe("[]");
    expect(row.reclaimed_bytes).toBe(0);
    expect(row.executed_at).toBeDefined();
  });
});

type FakeImage = { parent?: string; tagged?: boolean; inUse?: boolean; broken?: boolean };

function fakeDocker(images: Map<string, FakeImage>, deletes: URL[]) {
  return async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const parents = new Set([...images.values()].map((image) => image.parent));
    if (url.pathname.endsWith("/images/json")) {
      const dangling = [...images].filter(([id, image]) => !image.tagged && !parents.has(id));
      return Response.json(dangling.map(([Id]) => ({ Id, Size: 100, SharedSize: 40 })));
    }
    const id = decodeURIComponent(url.pathname.split("/")[3] ?? "");
    const image = images.get(id);
    if (!image) return new Response("No such image", { status: 404 });
    if (init?.method !== "DELETE") return Response.json({ Id: id, Parent: image.parent ?? "" });
    deletes.push(url);
    if (image.inUse) return new Response("image is being used", { status: 409 });
    if (image.broken) return new Response("disk error", { status: 500 });
    images.delete(id);
    return Response.json([{ Deleted: id }]);
  };
}

describe("executeCleanup on dangling images", () => {
  let restoreFetch: () => void = () => {};
  afterEach(() => restoreFetch());

  async function clean(images: Map<string, FakeImage>, ids: string[]) {
    const deletes: URL[] = [];
    const spy = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(fakeDocker(images, deletes), { preconnect: () => {} }),
    );
    restoreFetch = () => spy.mockRestore();
    const candidates = ids.map((id): ExecuteCandidate => ({ category: "dangling_image", id }));
    const { results } = await executeCleanup(candidates);
    return { deletes, results };
  }

  test("removes old builds and the parents they share in one round, never by force", async () => {
    const images = new Map<string, FakeImage>([
      ["base", { tagged: true }],
      ["shared", { parent: "base" }],
      ["step-1", { parent: "shared" }],
      ["old-1", { parent: "step-1" }],
      ["step-2", { parent: "shared" }],
      ["old-2", { parent: "step-2" }],
    ]);

    const { deletes, results } = await clean(images, ["old-1", "old-2"]);

    expect(results).toMatchObject([
      { id: "old-1", reclaimed_bytes: 60, error: null },
      { id: "old-2", reclaimed_bytes: 60, error: null },
    ]);
    expect([...images.keys()]).toEqual(["base"]);
    expect(deletes.every((url) => url.searchParams.get("noprune") === "true")).toBe(true);
    expect(deletes.some((url) => url.searchParams.has("force"))).toBe(false);
  });

  test("keeps the parents a tagged image was built from", async () => {
    const images = new Map<string, FakeImage>([
      ["shared", {}],
      ["live", { parent: "shared", tagged: true }],
      ["old", { parent: "shared" }],
    ]);

    await clean(images, ["old"]);

    expect([...images.keys()]).toEqual(["shared", "live"]);
  });

  test("reports a parent that Docker failed to remove", async () => {
    const images = new Map<string, FakeImage>([
      ["stuck", { broken: true }],
      ["old", { parent: "stuck" }],
    ]);

    const { results } = await clean(images, ["old"]);

    expect(results).toMatchObject([{ id: "old", reclaimed_bytes: 60 }]);
    expect(results[0]?.error).toContain("its unused parent stuck was not (500: disk error)");
    expect([...images.keys()]).toEqual(["stuck"]);
  });

  test("removes an image that lists no parent, as BuildKit images do", async () => {
    const images = new Map<string, FakeImage>([["old", {}]]);

    const { results } = await clean(images, ["old"]);

    expect(results).toMatchObject([{ id: "old", error: null }]);
    expect(images.size).toBe(0);
  });

  test("stops at a parent a container uses without failing the candidate", async () => {
    const images = new Map<string, FakeImage>([
      ["first", {}],
      ["used", { parent: "first", inUse: true }],
      ["old", { parent: "used" }],
    ]);

    const { results } = await clean(images, ["old"]);

    expect(results).toMatchObject([{ id: "old", reclaimed_bytes: 60, error: null }]);
    expect([...images.keys()]).toEqual(["first", "used"]);
  });
});
