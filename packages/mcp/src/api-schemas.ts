import { z } from "zod";
import type { ActiveWorkCounts, DeploySummary, RunStartedEvent } from "../../contract/src/index";

export function summarizeIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const at = issue.path.length > 0 ? issue.path.map((key) => key.toString()).join(".") : "body";
      return `${at}: ${issue.message}`;
    })
    .join("; ");
}

export function parseApiValue<T>(value: unknown, path: string, schema: z.ZodType<T>): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new Error(`invalid response from ${path}: ${summarizeIssues(result.error)}`);
  }
  return result.data;
}

export async function readJsonResponse<T>(
  res: Response,
  path: string,
  schema: z.ZodType<T>,
): Promise<T> {
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw new Error(`invalid response from ${path}: body is not valid JSON`);
  }
  return parseApiValue(body, path, schema);
}

export const ProjectSchema = z.looseObject({
  id: z.number(),
  name: z.string(),
  status: z.string(),
  github_url: z.string().nullable(),
  docker_image: z.string().nullable(),
  domain: z.string().nullable(),
  live_status: z.string().nullable().optional(),
  live_exit_code: z.number().nullable().optional(),
  live_checked_at: z.string().nullable().optional(),
  live_error: z.string().nullable().optional(),
});

export type ProjectRecord = z.infer<typeof ProjectSchema>;

export const ProjectListSchema = z.array(ProjectSchema);

export const ActiveWorkSchema: z.ZodType<ActiveWorkCounts> = z.object({
  builds_in_flight: z.number(),
  execs_in_flight: z.number(),
  crons_in_flight: z.number(),
  terminals_open: z.number(),
});

export const DeploySummarySchema: z.ZodType<DeploySummary> = z.object({
  action: z.enum(["created", "updated"]),
  project_id: z.number(),
  project_name: z.string(),
  env_keys: z.array(z.string()),
  run: z.boolean(),
  env_changes_pending_restart: z.boolean(),
});

export const StructuredErrorSchema = z.object({
  code: z.string(),
  message: z.string(),
});

export const RunStartedSchema: z.ZodType<RunStartedEvent> = z.object({
  run_id: z.number().int().positive(),
  project_id: z.number().int().positive(),
  status: z.literal("running"),
});

export const AcceptedDeploySchema = z.intersection(DeploySummarySchema, RunStartedSchema);

const ApiFailureSchema = z.looseObject({
  code: z.string(),
  message: z.string().optional(),
  error: z.string().optional(),
});

export async function readStructuredApiError(response: Response) {
  const parsed = ApiFailureSchema.safeParse(
    await response
      .clone()
      .json()
      .catch(() => null),
  );
  if (!parsed.success) return null;
  const body = parsed.data;
  return { ...body, message: body.message ?? body.error ?? `HTTP ${response.status}` };
}
