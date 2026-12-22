import { z } from "zod";
import { readJsonResponse } from "../api-schemas";
import {
  CRON_TIMEOUT_MAX_MS,
  CRON_TIMEOUT_MIN_MS,
  type DeleteEnvVarsResponse,
  isJsonObject,
  type MergeEnvVarsResponse,
  validateCronSchedule,
} from "../../../contract/src/index";
import type { ToolContext, ToolServer } from "./context";

const CronSchema = z.looseObject({
  id: z.number(),
  name: z.string(),
  schedule: z.string(),
  enabled: z.number(),
});
const CronRunSchema = z.object({
  ok: z.literal(true),
  run_id: z.number().int().positive().optional(),
});
const EnvListSchema = z.array(z.object({ key: z.string(), value: z.string() }));

const MergeEnvVarsSchema: z.ZodType<MergeEnvVarsResponse> = z.object({
  updated_keys: z.array(z.string()),
  restarted: z.boolean(),
});

const DeleteEnvVarsSchema: z.ZodType<DeleteEnvVarsResponse> = z.object({
  deleted_keys: z.array(z.string()),
  missing_keys: z.array(z.string()),
  restarted: z.boolean(),
});

const VolumeSchema = z.object({
  id: z.number(),
  name: z.string(),
  target: z.string(),
  docker_name: z.string(),
});

const DeleteVolumeSchema = z.object({ docker_name: z.string(), message: z.string() });

const ProjectFileSchema = z.object({
  id: z.number(),
  path: z.string(),
  mode: z.string(),
  source: z.string(),
  env_ref: z.string().nullable(),
});
export function registerEnvTools(this: void, server: ToolServer, client: ToolContext): void {
  const { apiResponse, resolveProject, readErrorMessage } = client;

  server.registerTool(
    "moor_env_list",
    {
      title: "List Environment Variables",
      description:
        "List environment variable names for a project without exposing values by default. Pass include_values=true only when the values are needed for an authorized diagnostic.",
      inputSchema: z.object({
        project: z.string().describe("Project name or ID"),
        include_values: z
          .boolean()
          .optional()
          .default(false)
          .describe("Include raw values in the response. Defaults to false."),
      }),
    },
    async ({ project, include_values }) => {
      const p = await resolveProject(project);
      const path = `/api/projects/${p.id}/envs`;
      const res = await apiResponse.get(path);
      if (!res.ok) throw new Error(`Failed: ${res.status}`);
      const vars = await readJsonResponse(res, path, EnvListSchema);
      if (vars.length === 0)
        return {
          content: [{ type: "text", text: "No environment variables set." }],
          structuredContent: { project: p.name, rows: [] },
        };
      const rows = include_values
        ? vars
        : vars.map((v) => ({ key: v.key, configured: true as const }));
      const text = include_values
        ? vars.map((v) => `${v.key}=${v.value}`).join("\n")
        : vars.map((v) => `${v.key}=(configured)`).join("\n");
      return { content: [{ type: "text", text }], structuredContent: { project: p.name, rows } };
    },
  );

  server.registerTool(
    "moor_env_set",
    {
      title: "Set Environment Variables",
      description:
        "Set environment variables for a project. Merges with existing vars. Automatically restarts the container if running. Returns updated_keys and restarted in structuredContent.",
      inputSchema: z.object({
        project: z.string().describe("Project name or ID"),
        vars: z
          .record(z.string(), z.string())
          .describe('Key-value pairs to set, e.g. { "DATABASE_URL": "postgres://..." }'),
      }),
    },
    async ({ project, vars }) => {
      const p = await resolveProject(project);
      const path = `/api/projects/${p.id}/envs`;
      const setRes = await apiResponse.post(path, { vars });
      if (!setRes.ok) throw new Error(`Failed to set envs: ${await readErrorMessage(setRes)}`);
      const result = await readJsonResponse(setRes, path, MergeEnvVarsSchema);
      const text = `Set ${result.updated_keys.join(", ")} on ${p.name}.${result.restarted ? " Container restarted." : ""}`;

      return {
        content: [{ type: "text", text }],
        structuredContent: {
          project: p.name,
          updated_keys: result.updated_keys,
          restarted: result.restarted,
        },
      };
    },
  );

  server.registerTool(
    "moor_cron_list",
    {
      title: "List Cron Jobs",
      description:
        "List the cron jobs configured for a project, including schedule, command, enabled state, and timeout.",
      inputSchema: z.object({
        project: z.string().describe("Project name or ID"),
      }),
    },
    async ({ project }) => {
      const p = await resolveProject(project);
      const res = await apiResponse.get(`/api/projects/${p.id}/crons`);
      if (!res.ok) throw new Error(`Failed to list crons: ${await readErrorMessage(res)}`);
      const crons = await readJsonResponse(res, "/crons", z.array(CronSchema));
      return {
        content: [{ type: "text", text: JSON.stringify(crons, null, 2) }],
        structuredContent: { project: p.name, crons },
      };
    },
  );

  server.registerTool(
    "moor_cron_create",
    {
      title: "Create Cron",
      description:
        "Creates a cron schedule on a project. Schedule is a 5-field crontab string with numeric values only (no jan/sun/etc.). Day-of-week uses 0=Sunday through 6=Saturday; 7 is not accepted. timeout_ms defaults to 10 minutes and supports up to 7 days. Returns the created cron in structuredContent.",
      inputSchema: z.object({
        project: z.string().describe("Project name or ID"),
        name: z.string().min(1).describe("Human-readable name for the cron"),
        schedule: z.string().describe('5-field crontab, e.g. "0 3 * * *" for 03:00 daily'),
        command: z.string().min(1).describe("Shell command to run inside the project's container"),
        timeout_ms: z
          .number()
          .int()
          .min(CRON_TIMEOUT_MIN_MS)
          .max(CRON_TIMEOUT_MAX_MS)
          .optional()
          .describe("Maximum run time in milliseconds. Defaults to 10 minutes; maximum is 7 days."),
      }),
    },
    async ({ project, name, schedule, command, timeout_ms }) => {
      const err = validateCronSchedule(schedule);
      if (err) throw new Error(`Invalid schedule: ${err}`);
      const p = await resolveProject(project);
      const res = await apiResponse.post(`/api/projects/${p.id}/crons`, {
        name,
        schedule,
        command,
        ...(timeout_ms === undefined ? {} : { timeout_ms }),
      });
      if (!res.ok) throw new Error(`Failed to create cron: ${await readErrorMessage(res)}`);
      const cron = await readJsonResponse(res, "/crons", CronSchema);
      return {
        content: [{ type: "text", text: JSON.stringify(cron, null, 2) }],
        structuredContent: cron,
      };
    },
  );

  server.registerTool(
    "moor_cron_update",
    {
      title: "Update Cron",
      description:
        "Updates a cron's fields by id, including timeout_ms. Schedule and timeout are validated if provided.",
      inputSchema: z.object({
        cron_id: z.number().int().positive().describe("Cron ID"),
        name: z.string().min(1).optional(),
        schedule: z.string().optional(),
        command: z.string().min(1).optional(),
        timeout_ms: z.number().int().min(CRON_TIMEOUT_MIN_MS).max(CRON_TIMEOUT_MAX_MS).optional(),
        enabled: z.boolean().optional().describe("Enable or disable the cron"),
      }),
    },
    async ({ cron_id, name, schedule, command, timeout_ms, enabled }) => {
      if (schedule !== undefined) {
        const err = validateCronSchedule(schedule);
        if (err) throw new Error(`Invalid schedule: ${err}`);
      }
      const body: Record<string, unknown> = {};
      if (name !== undefined) body.name = name;
      if (schedule !== undefined) body.schedule = schedule;
      if (command !== undefined) body.command = command;
      if (timeout_ms !== undefined) body.timeout_ms = timeout_ms;
      if (enabled !== undefined) body.enabled = enabled ? 1 : 0;
      if (Object.keys(body).length === 0) {
        throw new Error("Provide at least one field to update");
      }
      const res = await apiResponse.put(`/api/crons/${cron_id}`, body);
      if (!res.ok) throw new Error(`Failed to update cron: ${await readErrorMessage(res)}`);
      const cron = await readJsonResponse(res, "/crons", CronSchema);
      return {
        content: [{ type: "text", text: JSON.stringify(cron, null, 2) }],
        structuredContent: cron,
      };
    },
  );

  server.registerTool(
    "moor_cron_delete",
    {
      title: "Delete Cron",
      description: "Deletes a cron by id.",
      inputSchema: z.object({
        cron_id: z.number().int().positive().describe("Cron ID"),
      }),
    },
    async ({ cron_id }) => {
      const res = await apiResponse.delete(`/api/crons/${cron_id}`);
      if (!res.ok) throw new Error(`Failed to delete cron: ${await readErrorMessage(res)}`);
      return {
        content: [{ type: "text", text: `Deletion requested for cron ${cron_id}.` }],
        structuredContent: { cron_id, deletion_requested: true },
      };
    },
  );

  server.registerTool(
    "moor_cron_run",
    {
      title: "Run Cron Now",
      description:
        "Triggers a cron to run immediately. Requires the project's container to be running. Returns immediately with a run_id to poll with moor_run_get. Servers older than 0.55 send no run_id; find the run with moor_runs instead.",
      inputSchema: z.object({
        cron_id: z.number().int().positive().describe("Cron ID"),
      }),
    },
    async ({ cron_id }) => {
      const res = await apiResponse.post(`/api/crons/${cron_id}/run`);
      if (!res.ok) {
        const text = await readErrorMessage(res);
        let message = text;
        try {
          const parsed: unknown = JSON.parse(text);
          if (isJsonObject(parsed) && typeof parsed.error === "string") message = parsed.error;
        } catch {}
        throw new Error(message);
      }
      const started = CronRunSchema.safeParse(await res.json().catch(() => null));
      if (!started.success) {
        throw new Error(
          `Unexpected response for cron ${cron_id}; it may have started a run. Check moor_runs before retrying.`,
        );
      }
      const { run_id } = started.data;
      const text =
        run_id === undefined
          ? `Triggered cron ${cron_id}. This server did not return a run_id; find the run with moor_runs.`
          : `Triggered cron ${cron_id} as run ${run_id}. Poll it with moor_run_get.`;
      return {
        content: [{ type: "text", text }],
        structuredContent: {
          cron_id,
          triggered: true,
          ...(run_id === undefined ? {} : { run_id }),
        },
      };
    },
  );

  server.registerTool(
    "moor_env_delete",
    {
      title: "Delete Environment Variables",
      description:
        "Removes one or more environment variables from a project. Restarts the container only if at least one key was actually deleted AND the project was running.",
      inputSchema: z.object({
        project: z.string().describe("Project name or ID"),
        keys: z.array(z.string().min(1)).min(1).describe("Env var keys to remove"),
      }),
    },
    async ({ project, keys }) => {
      const p = await resolveProject(project);

      const path = `/api/projects/${p.id}/envs/delete`;
      const res = await apiResponse.post(path, { keys });
      if (!res.ok) {
        const detail = await res.text();
        throw new Error(`Failed to delete envs: ${detail || `HTTP ${res.status}`}`);
      }
      const {
        deleted_keys: toDelete,
        restarted,
        missing_keys: missing,
      } = await readJsonResponse(res, path, DeleteEnvVarsSchema);
      let text = toDelete.length
        ? `Deleted ${toDelete.join(", ")} from ${p.name}.`
        : `No matching keys on ${p.name}.`;
      if (missing.length > 0) text += ` (Not present: ${missing.join(", ")}.)`;

      if (restarted) text += " Container restarted.";

      return {
        content: [{ type: "text", text }],
        structuredContent: {
          project: p.name,
          deleted_keys: toDelete,
          missing_keys: missing,
          restarted,
        },
      };
    },
  );
}

export function registerStorageTools(this: void, server: ToolServer, client: ToolContext): void {
  const { apiResponse, resolveProject, readErrorMessage } = client;

  server.registerTool(
    "moor_volume_list",
    {
      title: "List Project Volumes",
      description:
        "List the named Docker volumes attached to a project. Each entry includes the logical name (per-project handle), the in-container target path, and the actual Docker volume name (for `docker volume ls` / `docker volume inspect` outside moor).",
      inputSchema: z.object({
        project: z.string().describe("Project name or ID"),
      }),
    },
    async ({ project }) => {
      const p = await resolveProject(project);
      const path = `/api/projects/${p.id}/volumes`;
      const res = await apiResponse.get(path);
      if (!res.ok) throw new Error(`Failed: ${await readErrorMessage(res)}`);
      const rows = await readJsonResponse(res, path, z.array(VolumeSchema));
      if (rows.length === 0) {
        return { content: [{ type: "text", text: `No volumes attached to ${p.name}.` }] };
      }
      const lines = rows.map(
        (v) => `id=${v.id}  name=${v.name}  target=${v.target}  docker_name=${v.docker_name}`,
      );
      return { content: [{ type: "text", text: lines.join("\n") }] };
    },
  );

  server.registerTool(
    "moor_volume_add",
    {
      title: "Add Project Volume",
      description:
        "Attach a named Docker volume to a project. The volume is created lazily by Docker on first container start; moor stores the mount config (logical name, in-container target, and the generated docker_name like moor-<project>-<name>). Takes effect on container recreate (next moor_rebuild / moor_restart / moor_deploy / moor_project run) — already-running containers keep their existing mounts.",
      inputSchema: z.object({
        project: z.string().describe("Project name or ID"),
        name: z
          .string()
          .min(1)
          .describe("Logical volume name (unique per project; alphanumeric/_/-)"),
        target: z
          .string()
          .min(1)
          .describe("Absolute in-container mount path (e.g. /var/lib/postgresql/data)"),
      }),
    },
    async ({ project, name, target }) => {
      const p = await resolveProject(project);
      const path = `/api/projects/${p.id}/volumes`;
      const res = await apiResponse.post(path, { name, target });
      if (!res.ok) throw new Error(`Failed: ${await readErrorMessage(res)}`);
      const created = await readJsonResponse(res, path, VolumeSchema);
      return {
        content: [
          {
            type: "text",
            text: `Attached volume to ${p.name}: id=${created.id}, name=${created.name}, target=${created.target}, docker_name=${created.docker_name}. Mount applies on next container recreate.`,
          },
        ],
      };
    },
  );

  server.registerTool(
    "moor_volume_remove",
    {
      title: "Remove Project Volume Mount",
      description:
        "Detach a named volume from a project's mount config. The underlying Docker volume (and its data) is intentionally preserved — to actually delete the data, use moor_project_delete with purge_volumes:true, or run `docker volume rm <docker_name>` manually. Takes effect on next container recreate.",
      inputSchema: z.object({
        project: z.string().describe("Project name or ID"),
        volume_id: z.number().int().positive().describe("Volume ID from moor_volume_list"),
      }),
    },
    async ({ project, volume_id }) => {
      const p = await resolveProject(project);
      const path = `/api/projects/${p.id}/volumes/${volume_id}`;
      const res = await apiResponse.delete(path);
      if (res.status === 404) throw new Error(`Volume ${volume_id} not found on project ${p.name}`);
      if (!res.ok) throw new Error(`Failed: ${await readErrorMessage(res)}`);
      const body = await readJsonResponse(res, path, DeleteVolumeSchema);
      return { content: [{ type: "text", text: body.message }] };
    },
  );

  server.registerTool(
    "moor_file_set",
    {
      title: "Set Project File",
      description:
        "Declare a file to inject into a project's container. moor writes it via a tar archive PUT right before the container starts, on every recreate, honoring the octal mode (e.g. 0600 for a TLS key). Identified by path — setting the same path again updates its content/mode rather than duplicating. Provide exactly one of content (inline) or env_ref (the name of a project env var to source content from at create time, so a secret stays in the env store instead of plaintext here). Takes effect on next container recreate (moor_rebuild / moor_restart / moor_deploy / moor_project run).",
      inputSchema: z.object({
        project: z.string().describe("Project name or ID"),
        path: z
          .string()
          .min(1)
          .describe("Absolute in-container destination path, e.g. /etc/ssl/cert.pem"),
        content: z
          .string()
          .optional()
          .describe("Inline file contents. Provide exactly one of content or env_ref."),
        env_ref: z
          .string()
          .optional()
          .describe(
            "Name of a project env var to source the contents from at create time. Keeps secrets (keys, certs) in the env store instead of plaintext here. Provide exactly one of content or env_ref.",
          ),
        mode: z
          .string()
          .optional()
          .describe(
            "Octal permission string applied in the tar header, e.g. '0600'. Default '0644'.",
          ),
      }),
    },
    async ({ project, path, content, env_ref, mode }) => {
      const p = await resolveProject(project);
      const body: Record<string, unknown> = { path };
      if (content !== undefined) body.content = content;
      if (env_ref !== undefined) body.env_ref = env_ref;
      if (mode !== undefined) body.mode = mode;
      const filesPath = `/api/projects/${p.id}/files`;
      const res = await apiResponse.post(filesPath, body);
      if (!res.ok) throw new Error(`Failed: ${await readErrorMessage(res)}`);
      const saved = await readJsonResponse(res, filesPath, ProjectFileSchema);
      const verb = res.status === 201 ? "Added" : "Updated";
      return {
        content: [
          {
            type: "text",
            text: `${verb} file on ${p.name}: id=${saved.id}, path=${saved.path}, mode=${saved.mode}, source=${saved.source}${saved.env_ref ? ` (env_ref=${saved.env_ref})` : ""}. Written into the container on next recreate.`,
          },
        ],
      };
    },
  );

  server.registerTool(
    "moor_file_list",
    {
      title: "List Project Files",
      description:
        "List the declarative files configured for a project. Each entry shows the in-container path, octal mode, and how content is sourced (inline or env). Raw inline content is never returned (it may be large, and env-sourced content lives in the env store).",
      inputSchema: z.object({
        project: z.string().describe("Project name or ID"),
      }),
    },
    async ({ project }) => {
      const p = await resolveProject(project);
      const path = `/api/projects/${p.id}/files`;
      const res = await apiResponse.get(path);
      if (!res.ok) throw new Error(`Failed: ${await readErrorMessage(res)}`);
      const rows = await readJsonResponse(res, path, z.array(ProjectFileSchema));
      if (rows.length === 0) {
        return { content: [{ type: "text", text: `No files configured for ${p.name}.` }] };
      }
      const lines = rows.map(
        (f) =>
          `id=${f.id}  path=${f.path}  mode=${f.mode}  source=${f.source}${f.env_ref ? `  env_ref=${f.env_ref}` : ""}`,
      );
      return { content: [{ type: "text", text: lines.join("\n") }] };
    },
  );

  server.registerTool(
    "moor_file_remove",
    {
      title: "Remove Project File",
      description:
        "Remove a declared file from a project's injection set. The file stops being written on future container recreates; a copy already present in a running container is not deleted until the next recreate. Takes effect on next container recreate.",
      inputSchema: z.object({
        project: z.string().describe("Project name or ID"),
        file_id: z.number().int().positive().describe("File ID from moor_file_list"),
      }),
    },
    async ({ project, file_id }) => {
      const p = await resolveProject(project);
      const res = await apiResponse.delete(`/api/projects/${p.id}/files/${file_id}`);
      if (res.status === 404) throw new Error(`File ${file_id} not found on project ${p.name}`);
      if (!res.ok) throw new Error(`Failed: ${await readErrorMessage(res)}`);
      return {
        content: [
          {
            type: "text",
            text: `Removed file ${file_id} from ${p.name}. Applies on next container recreate.`,
          },
        ],
      };
    },
  );
}
