import db, { requireRow } from "./db";
import { SOCKET as SOCKET_PATH } from "./docker";
import { isJsonObject } from "./http";
import { parseSystemDf, parseSystemDfResponse, type SystemDfResponse } from "./server-stats";

const SCOPES = ["build_cache", "dangling_image"] as const;
export type CleanupScope = (typeof SCOPES)[number];

export type PlanCandidate =
  | { category: "build_cache"; reclaimable_bytes: number; label: "caution" }
  | {
      category: "dangling_image";
      id: string;
      reclaimable_bytes: number;
      repo_tags: string[];
      label: "safe";
    };

export type ExecuteCandidate =
  | { category: "build_cache" }
  | { category: "dangling_image"; id: string };

export type ExecuteResult =
  | { category: "build_cache"; reclaimed_bytes: number; error: string | null }
  | { category: "dangling_image"; id: string; reclaimed_bytes: number; error: string | null };

export type PlanResponse = {
  candidates: PlanCandidate[];
  total_reclaimable_bytes: number;
};

export type ExecuteResponse = {
  audit_id: number;
  results: ExecuteResult[];
  total_reclaimed_bytes: number;
};

type ImageSummary = {
  Id: string;
  RepoTags?: string[] | null;
  Size: number;
  SharedSize?: number;
  Containers?: number;
};

export function validateScope(input: unknown):
  | {
      ok: true;
      value: CleanupScope[];
    }
  | { ok: false; error: string } {
  if (input === undefined || input === null) return { ok: true, value: [...SCOPES] };
  if (!Array.isArray(input)) return { ok: false, error: "scope must be an array of strings" };
  const out: CleanupScope[] = [];
  for (const item of input) {
    if (typeof item !== "string") return { ok: false, error: "scope items must be strings" };
    if (!isCleanupScope(item)) {
      return {
        ok: false,
        error: `unknown scope "${item}". v1 supports: ${SCOPES.join(", ")}`,
      };
    }
    if (!out.includes(item)) out.push(item);
  }
  return { ok: true, value: out.length > 0 ? out : [...SCOPES] };
}

export function validateExecuteCandidates(input: unknown):
  | {
      ok: true;
      value: ExecuteCandidate[];
    }
  | { ok: false; error: string } {
  if (!Array.isArray(input)) return { ok: false, error: "candidates must be an array" };
  if (input.length === 0) {
    return {
      ok: false,
      error:
        "candidates must not be empty — run moor server cleanup plan first, then pass the candidates you keep to moor server cleanup execute --file <path>",
    };
  }
  const out: ExecuteCandidate[] = [];
  for (const raw of input) {
    if (!raw || typeof raw !== "object")
      return { ok: false, error: "each candidate must be an object" };
    if (!isJsonObject(raw)) return { ok: false, error: "each candidate must be an object" };
    const c = raw;
    if (c.category === "build_cache") {
      out.push({ category: "build_cache" });
      continue;
    }
    if (c.category === "dangling_image") {
      if (typeof c.id !== "string" || c.id.length === 0) {
        return { ok: false, error: "dangling_image candidate requires non-empty id" };
      }
      out.push({ category: "dangling_image", id: c.id });
      continue;
    }
    return {
      ok: false,
      error: `unknown candidate category "${String(c.category)}"`,
    };
  }
  return { ok: true, value: out };
}

function isCleanupScope(value: string): value is CleanupScope {
  return SCOPES.some((scope) => scope === value);
}

export function summarizeBuildCachePlan(df: SystemDfResponse): PlanCandidate | null {
  const summary = parseSystemDf(df).build_cache;
  if (summary.reclaimable_bytes <= 0) return null;
  return {
    category: "build_cache",
    reclaimable_bytes: summary.reclaimable_bytes,
    label: "caution",
  };
}

export function summarizeDanglingImagesPlan(
  images: ImageSummary[],
  inUseImageIds: ReadonlySet<string> = new Set(),
): PlanCandidate[] {
  const out: PlanCandidate[] = [];
  for (const img of images) {
    if (inUseImageIds.has(img.Id)) continue;
    const unique = Math.max(0, (img.Size ?? 0) - (img.SharedSize ?? 0));
    if (unique <= 0) continue;
    out.push({
      category: "dangling_image",
      id: img.Id,
      reclaimable_bytes: unique,
      repo_tags: img.RepoTags ?? [],
      label: "safe",
    });
  }
  return out;
}

async function dockerJson(path: string, init?: RequestInit): Promise<unknown> {
  const res = await fetch(`http://localhost${path}`, {
    unix: SOCKET_PATH,
    signal: AbortSignal.timeout(30_000),
    ...init,
  });
  if (!res.ok) {
    throw new Error(
      `docker ${init?.method ?? "GET"} ${path} -> ${res.status}: ${await res.text()}`,
    );
  }
  return await res.json();
}

function requireArray(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`docker ${path}: expected a JSON array`);
  return value;
}

function parseImageSummary(value: unknown): ImageSummary | null {
  if (!isJsonObject(value) || typeof value.Id !== "string" || value.Id === "") return null;
  if (typeof value.Size !== "number") return null;
  return {
    Id: value.Id,
    Size: value.Size,
    SharedSize: typeof value.SharedSize === "number" ? value.SharedSize : undefined,
    Containers: typeof value.Containers === "number" ? value.Containers : undefined,
    RepoTags: Array.isArray(value.RepoTags)
      ? value.RepoTags.filter((tag): tag is string => typeof tag === "string")
      : null,
  };
}

async function fetchSystemDf(): Promise<SystemDfResponse> {
  const path = "/v1.44/system/df";
  const df = parseSystemDfResponse(await dockerJson(path));
  if (!df) throw new Error(`docker ${path}: expected a JSON object`);
  return df;
}

async function fetchDanglingImages(): Promise<ImageSummary[]> {
  const q = encodeURIComponent(JSON.stringify({ dangling: ["true"] }));
  const path = `/v1.44/images/json?shared-size=true&filters=${q}`;
  const images: ImageSummary[] = [];
  for (const entry of requireArray(await dockerJson(path), path)) {
    const image = parseImageSummary(entry);
    if (!image) throw new Error(`docker ${path}: invalid image summary`);
    images.push(image);
  }
  return images;
}

async function fetchContainerImageIds(): Promise<Set<string>> {
  const path = "/v1.44/containers/json?all=true";
  const out = new Set<string>();
  for (const c of requireArray(await dockerJson(path), path)) {
    if (!isJsonObject(c) || typeof c.ImageID !== "string") {
      throw new Error(`docker ${path}: container entry missing ImageID`);
    }
    if (c.ImageID !== "") out.add(c.ImageID);
  }
  return out;
}

export async function planCleanup(scope: CleanupScope[]): Promise<PlanResponse> {
  const candidates: PlanCandidate[] = [];

  if (scope.includes("build_cache")) {
    const df = await fetchSystemDf();
    const row = summarizeBuildCachePlan(df);
    if (row) candidates.push(row);
  }

  if (scope.includes("dangling_image")) {
    const [images, inUse] = await Promise.all([fetchDanglingImages(), fetchContainerImageIds()]);
    candidates.push(...summarizeDanglingImagesPlan(images, inUse));
  }

  const total_reclaimable_bytes = candidates.reduce((s, c) => s + c.reclaimable_bytes, 0);
  return { candidates, total_reclaimable_bytes };
}

async function revalidateDanglingImage(id: string): Promise<number | null> {
  const current = await fetchDanglingImages();
  const match = current.find((img) => img.Id === id);
  if (!match) return null;
  return Math.max(0, (match.Size ?? 0) - (match.SharedSize ?? 0));
}

async function executeBuildCache(): Promise<ExecuteResult> {
  try {
    const res = await dockerJson("/v1.44/build/prune", {
      method: "POST",
    });
    return {
      category: "build_cache",
      reclaimed_bytes:
        isJsonObject(res) && typeof res.SpaceReclaimed === "number" ? res.SpaceReclaimed : 0,
      error: null,
    };
  } catch (e) {
    return {
      category: "build_cache",
      reclaimed_bytes: 0,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

async function fetchParentImageId(id: string): Promise<string> {
  const image = await dockerJson(`/v1.44/images/${encodeURIComponent(id)}/json`);
  return isJsonObject(image) && typeof image.Parent === "string" ? image.Parent : "";
}

function deleteImage(id: string): Promise<Response> {
  return fetch(`http://localhost/v1.44/images/${encodeURIComponent(id)}?noprune=true`, {
    unix: SOCKET_PATH,
    method: "DELETE",
    signal: AbortSignal.timeout(30_000),
  });
}

async function deleteUnusedParents(firstParent: string): Promise<string | null> {
  let id = firstParent;
  try {
    while (id !== "" && (await revalidateDanglingImage(id)) !== null) {
      const parent = await fetchParentImageId(id);
      const res = await deleteImage(id);
      if (res.status === 409) return null;
      if (!res.ok && res.status !== 404) throw new Error(`${res.status}: ${await res.text()}`);
      id = parent;
    }
    return null;
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    return `image removed, but its unused parent ${id} was not (${reason}); plan and run the cleanup again`;
  }
}

async function executeDanglingImage(id: string): Promise<ExecuteResult> {
  try {
    const expected = await revalidateDanglingImage(id);
    if (expected === null) {
      return {
        category: "dangling_image",
        id,
        reclaimed_bytes: 0,

        error: "no longer dangling at execute time; skipped",
      };
    }

    const parent = await fetchParentImageId(id);
    const res = await deleteImage(id);
    if (!res.ok && res.status !== 404) {
      const body = await res.text();

      if (res.status === 409 && body.includes("is being used")) {
        return {
          category: "dangling_image",
          id,
          reclaimed_bytes: 0,
          error: "referenced by a container at execute time; skipped (use docker rm to unblock)",
        };
      }
      return {
        category: "dangling_image",
        id,
        reclaimed_bytes: 0,
        error: `docker DELETE /images/${id} -> ${res.status}: ${body}`,
      };
    }
    const parentError = await deleteUnusedParents(parent);

    return {
      category: "dangling_image",
      id,
      reclaimed_bytes: res.status === 404 ? 0 : expected,
      error: parentError,
    };
  } catch (e) {
    return {
      category: "dangling_image",
      id,
      reclaimed_bytes: 0,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

export async function executeCleanup(candidates: ExecuteCandidate[]): Promise<ExecuteResponse> {
  const results: ExecuteResult[] = [];

  for (const c of candidates) {
    if (c.category === "build_cache") {
      results.push(await executeBuildCache());
    } else {
      results.push(await executeDanglingImage(c.id));
    }
  }

  const total_reclaimed_bytes = results.reduce((s, r) => s + r.reclaimed_bytes, 0);

  const inserted = requireRow(
    db
      .query<
        {
          id: number;
        },
        import("bun:sqlite").SQLQueryBindings[]
      >(
        `INSERT INTO cleanup_audit (candidates_json, results_json, reclaimed_bytes)
       VALUES (?, ?, ?)
       RETURNING id`,
      )
      .get(JSON.stringify(candidates), JSON.stringify(results), total_reclaimed_bytes),
  );

  return { audit_id: inserted.id, results, total_reclaimed_bytes };
}
