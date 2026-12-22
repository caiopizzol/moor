import { z } from "zod";
import { readJsonResponse } from "../api-schemas";
import { formatBytes } from "../format";
import type { ToolContext, ToolServer } from "./context";

const PLAN_PATH = "/api/server/cleanup/plan";
const EXECUTE_PATH = "/api/server/cleanup/execute";

const BytesSchema = z.number().nonnegative();

const PlanCandidateSchema = z.discriminatedUnion("category", [
  z.object({
    category: z.literal("build_cache"),
    reclaimable_bytes: BytesSchema,
    label: z.literal("caution"),
  }),
  z.object({
    category: z.literal("dangling_image"),
    id: z.string().refine((id) => id.trim().length > 0, "must not be empty"),
    reclaimable_bytes: BytesSchema,
    repo_tags: z.array(z.string()),
    label: z.literal("safe"),
  }),
]);

const PlanResponseSchema = z
  .object({
    candidates: z.array(PlanCandidateSchema),
    total_reclaimable_bytes: BytesSchema,
  })
  .refine(
    (plan) =>
      plan.total_reclaimable_bytes ===
      plan.candidates.reduce((sum, candidate) => sum + candidate.reclaimable_bytes, 0),
    {
      message: "does not equal the sum of candidate reclaimable_bytes",
      path: ["total_reclaimable_bytes"],
    },
  );

const ExecuteResultSchema = z.discriminatedUnion("category", [
  z.object({
    category: z.literal("build_cache"),
    reclaimed_bytes: BytesSchema,
    error: z.string().nullable(),
  }),
  z.object({
    category: z.literal("dangling_image"),
    id: z.string(),
    reclaimed_bytes: BytesSchema,
    error: z.string().nullable(),
  }),
]);

const ExecuteResponseSchema = z
  .object({
    audit_id: z.number().int().positive(),
    total_reclaimed_bytes: BytesSchema,
    results: z.array(ExecuteResultSchema),
  })
  .refine(
    (data) =>
      data.total_reclaimed_bytes ===
      data.results.reduce((sum, result) => sum + result.reclaimed_bytes, 0),
    {
      message: "does not equal the sum of result reclaimed_bytes",
      path: ["total_reclaimed_bytes"],
    },
  );

type ExecuteCandidate = { category: "build_cache" } | { category: "dangling_image"; id: string };

function executeResultsMismatch(
  candidates: ExecuteCandidate[],
  data: z.infer<typeof ExecuteResponseSchema>,
): string | null {
  if (data.results.length !== candidates.length) {
    return `results has ${data.results.length} entries for ${candidates.length} submitted candidate(s)`;
  }
  for (const [i, result] of data.results.entries()) {
    const candidate = candidates[i];
    if (!candidate || result.category !== candidate.category) {
      return `results.${i}: category does not match the submitted candidate`;
    }
    if (
      result.category === "dangling_image" &&
      candidate.category === "dangling_image" &&
      result.id !== candidate.id
    ) {
      return `results.${i}: id does not match the submitted candidate`;
    }
  }
  return null;
}
async function readExecuteResponse(
  res: Response,
  candidates: ExecuteCandidate[],
): Promise<z.infer<typeof ExecuteResponseSchema>> {
  try {
    const data = await readJsonResponse(res, EXECUTE_PATH, ExecuteResponseSchema);
    const mismatch = executeResultsMismatch(candidates, data);
    if (mismatch) throw new Error(`invalid response from ${EXECUTE_PATH}: ${mismatch}`);
    return data;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    throw new Error(
      `${message}. Outcome unknown: deletion may have partially happened. Inspect the server (moor_stats, moor_cleanup_plan) before retrying.`,
    );
  }
}

export function registerCleanupTools(this: void, server: ToolServer, client: ToolContext): void {
  const { apiResponse, readErrorMessage } = client;

  server.registerTool(
    "moor_cleanup_plan",
    {
      title: "Cleanup Plan (dry-run)",
      description:
        "Dry-run: list Docker build cache (one host-wide prune) and dangling images (per ID) that can be deleted. Covers the whole host, including cache and images Moor did not create. Returns candidates with reclaimable bytes; image sizes are estimates that can count shared layers more than once or leave them out. Pass the same candidate list to moor_cleanup_execute to actually delete. No state is kept between plan and execute — execute re-validates eligibility against current Docker state.",
      inputSchema: z.object({
        scope: z
          .array(z.enum(["build_cache", "dangling_image"]))
          .optional()
          .describe("Subset of categories to plan. Defaults to all v1 categories."),
      }),
    },
    async ({ scope }) => {
      const res = await apiResponse.post(PLAN_PATH, { scope });
      if (!res.ok) throw new Error(`plan failed: ${res.status} ${await readErrorMessage(res)}`);
      const data = await readJsonResponse(res, PLAN_PATH, PlanResponseSchema);
      if (data.candidates.length === 0) {
        return { content: [{ type: "text", text: "Nothing to clean up." }] };
      }
      const lines = [
        `${data.candidates.length} candidate(s), total reclaimable: ${formatBytes(data.total_reclaimable_bytes)}.`,
        "Pass the candidates_json block below back to moor_cleanup_execute to delete.",
        "",
      ];
      for (const c of data.candidates) {
        if (c.category === "build_cache") {
          lines.push(
            `build_cache [${c.label}] — ${formatBytes(c.reclaimable_bytes)} reclaimable (host-wide prune)`,
          );
        } else {
          const tags = c.repo_tags.length > 0 ? ` tags=${c.repo_tags.join(",")}` : "";
          lines.push(
            `dangling_image [${c.label}] id=${c.id} ${formatBytes(c.reclaimable_bytes)}${tags}`,
          );
        }
      }

      lines.push("", "candidates_json:", JSON.stringify(data.candidates, null, 2));
      return { content: [{ type: "text", text: lines.join("\n") }] };
    },
  );

  server.registerTool(
    "moor_cleanup_execute",
    {
      title: "Cleanup Execute",
      description:
        "Permanently delete the candidates returned by moor_cleanup_plan. Run the plan first and pass only what the user agreed to delete. build_cache prunes the cache for the whole host, so later builds can be slower. Server uses only the identifying fields (category + id where applicable) and re-validates eligibility against current Docker state immediately before each delete — Docker state can change between plan and execute. A dangling image is removed with its unused, untagged layers, so one round is enough. Reclaimed image sizes are estimates that can count shared layers more than once or leave them out; compare moor_stats before and after for the real change. Every execute writes an audit row.",
      inputSchema: z.object({
        candidates: z
          .array(
            z.union([
              z.object({ category: z.literal("build_cache") }).passthrough(),
              z
                .object({ category: z.literal("dangling_image"), id: z.string().min(1) })
                .passthrough(),
            ]),
          )
          .min(1)
          .describe("Candidates from moor_cleanup_plan. Extra fields are ignored server-side."),
      }),
    },
    async ({ candidates }) => {
      const res = await apiResponse.post(EXECUTE_PATH, { candidates });
      if (!res.ok) throw new Error(`execute failed: ${res.status} ${await readErrorMessage(res)}`);
      const data = await readExecuteResponse(res, candidates);
      const lines = [
        `audit_id=${data.audit_id} total_reclaimed=${formatBytes(data.total_reclaimed_bytes)}`,
        "",
      ];
      for (const r of data.results) {
        const status = r.error ? `ERROR: ${r.error}` : "ok";
        if (r.category === "build_cache") {
          lines.push(`build_cache: reclaimed=${formatBytes(r.reclaimed_bytes)} ${status}`);
        } else {
          lines.push(
            `dangling_image id=${r.id} reclaimed=${formatBytes(r.reclaimed_bytes)} ${status}`,
          );
        }
      }
      return { content: [{ type: "text", text: lines.join("\n") }] };
    },
  );
}
