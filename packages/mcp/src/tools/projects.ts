import { z } from "zod";
import { type DeploySummary, isJsonObject, serverAddresses } from "../../../contract/src/index";
import {
  AcceptedDeploySchema,
  readStructuredApiError,
  ProjectListSchema,
  readJsonResponse,
} from "../api-schemas";
import type { SseReadResult, ToolContext, ToolServer } from "./context";

const DeployPreflightPlanSchema = z.object({
  ready: z.boolean(),
  action: z.enum(["create", "update"]),
  project_name: z.string(),
  project_id: z.number().nullable(),
  checks: z.array(
    z.looseObject({
      name: z.string(),
      ok: z.boolean(),
      code: z.string().optional(),
      message: z.string().optional(),
    }),
  ),
  blockers: z.array(z.looseObject({ code: z.string(), message: z.string() })),
  next_action: z.string(),
});

const DeleteProjectSchema = z.object({ volumes_purged: z.number().optional() });
export function registerProjectTools(this: void, server: ToolServer, client: ToolContext): void {
  const { apiResponse, resolveProject } = client;

  server.registerTool(
    "moor_status",
    {
      title: "List Projects",
      description:
        "List all projects managed by Moor. `status` is moor's recorded state (only changes on explicit start/stop/build/cancel). `live_status` is Docker's view at last successful inspect; differences (e.g. recorded='running' live='error') mean moor missed an external change like a host docker stop, crash, or OOM kill. An app stopped through moor is live='stopped' even if Docker had to kill it (exit code 137), unless it ran out of memory. live='restarting' means the app exited and Docker is restarting it, or did within the last 10 seconds. If it persists, the app is crash looping: read moor_logs for the cause (`live_exit_code` is its last exit code when known). `live_error` non-null means the most recent inspect failed and the live_* values are the last successful snapshot, not necessarily current. `server_addresses` are the loopback addresses assigned to the app: they answer only on the server itself and only while the app is running. Public traffic uses `domain`.",
    },
    async () => {
      const res = await apiResponse.get("/api/projects");
      if (!res.ok) throw new Error(`Failed: ${res.status}`);
      const projects = await readJsonResponse(res, "/api/projects", ProjectListSchema);
      const summary = projects.map((p) => ({
        name: p.name,
        status: p.status,
        live_status: p.live_status ?? null,
        live_exit_code: p.live_exit_code ?? null,
        live_checked_at: p.live_checked_at ?? null,
        live_error: p.live_error ?? null,
        source: p.docker_image || p.github_url || null,
        domain: p.domain,
        server_addresses: serverAddresses(p.ports),
      }));
      return { content: [{ type: "text", text: JSON.stringify(summary, null, 2) }] };
    },
  );

  server.registerTool(
    "moor_project_get",
    {
      title: "Get Project",
      description:
        "Returns the full record for a project (source, branch, dockerfile, domain, status, container id, restart policy, assigned ports).",
      inputSchema: z.object({
        project: z.string().describe("Project name or ID"),
      }),
    },
    async ({ project }) => {
      const p = await resolveProject(project);
      return { content: [{ type: "text", text: JSON.stringify(p, null, 2) }] };
    },
  );

  registerDeployTools(server, client);
}

export function registerProjectRemovalTools(
  this: void,
  server: ToolServer,
  client: ToolContext,
): void {
  const { apiResponse, resolveProject, readErrorMessage } = client;

  server.registerTool(
    "moor_project_delete",
    {
      title: "Delete Project",
      description:
        "Stops and removes the container, then deletes the project record with its env vars, crons, injected files, run output, and stored history. Requires confirm_name to match the resolved project name exactly. Irreversible: use only when the user asked to remove this project; to pause an app, use moor_stop. Named Docker volumes are preserved by default (data survives so a recreated project can remount them); pass purge_volumes: true to also delete the underlying Docker volumes — that deletion is also irreversible.",
      inputSchema: z.object({
        project: z.string().describe("Project name or ID to delete"),
        confirm_name: z
          .string()
          .describe(
            "Must equal the resolved project's name. Guards against deleting the wrong project.",
          ),
        purge_volumes: z
          .boolean()
          .optional()
          .default(false)
          .describe(
            "Also delete the underlying Docker volumes (their data). Default false: project gone, volumes (and their data) preserved. The volume metadata is cleaned up either way; this flag only controls whether the data goes too.",
          ),
      }),
    },
    async ({ project, confirm_name, purge_volumes }) => {
      const p = await resolveProject(project);
      if (confirm_name !== p.name) {
        throw new Error(
          `confirm_name "${confirm_name}" does not match resolved project name "${p.name}". Refusing to delete.`,
        );
      }
      const qs = purge_volumes ? "?purge_volumes=true" : "";
      const path = `/api/projects/${p.id}${qs}`;
      const res = await apiResponse.delete(path);
      if (!res.ok) {
        const failure: unknown = await res
          .clone()
          .json()
          .catch(() => null);
        if (isJsonObject(failure) && failure.project_deleted === true) {
          throw new Error(
            `Project ${p.name} (id=${p.id}) is deleted, so do not delete it again. Cleanup failed: ${typeof failure.message === "string" ? failure.message : "no details"}`,
          );
        }
        throw new Error(
          `Deleting project ${p.name} (id=${p.id}) did not complete: ${await readErrorMessage(res)}`,
        );
      }

      if (res.status === 204) {
        return { content: [{ type: "text", text: `Deleted project ${p.name} (id=${p.id}).` }] };
      }
      const body = await readJsonResponse(res, path, DeleteProjectSchema);
      return {
        content: [
          {
            type: "text",
            text: `Deleted project ${p.name} (id=${p.id}). Purged ${body.volumes_purged ?? 0} Docker volume(s).`,
          },
        ],
      };
    },
  );
}

function registerDeployTools(this: void, server: ToolServer, client: ToolContext): void {
  const { apiResponse, readErrorMessage, readSSE } = client;

  server.registerTool(
    "moor_deploy_preflight",
    {
      title: "Preflight Deployment",
      description:
        "Check a deployment before running it: request validity, project and domain conflicts, and whether Moor can read the repository and branch with the given credential. Returns blockers and the next action. Nothing is built or changed, except a source credential's recorded check result. Set run=false for a configuration-only update, which skips the repository check.",
      inputSchema: z.object({
        name: z
          .string()
          .regex(
            /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/,
            "name must start with an alphanumeric character; allowed chars: a-z, A-Z, 0-9, _, -",
          )
          .describe("Project name"),
        github_url: z.string().optional().describe("GitHub repository URL"),
        docker_image: z.string().optional().describe("Docker image reference"),
        branch: z
          .string()
          .optional()
          .describe(
            "Branch to deploy. Defaults to the repository's default branch for a new project, or to main when run is false.",
          ),
        domain: z.string().optional().describe("Public domain to check for conflicts"),
        run: z.boolean().optional().describe("Whether the deployment will build and start"),
        source_credential_id: z
          .number()
          .int()
          .positive()
          .nullable()
          .optional()
          .describe("Credential ID to use, or null to detach"),
        update_existing: z
          .boolean()
          .optional()
          .default(false)
          .describe("Allow deployment to update an existing project"),
      }),
    },
    async (input) => {
      const response = await apiResponse.post("/api/deploy/preflight", input);
      if (!response.ok)
        throw new Error(`Failed: ${response.status} ${await readErrorMessage(response)}`);
      const plan = await readJsonResponse(
        response,
        "/api/deploy/preflight",
        DeployPreflightPlanSchema,
      );
      return {
        content: [{ type: "text", text: renderDeployPreflight(plan) }],
        structuredContent: plan,
        ...(plan.ready ? {} : { isError: true }),
      };
    },
  );

  server.registerTool(
    "moor_deploy",
    {
      title: "Deploy Project",
      description:
        "Create-or-update a project end to end: metadata, env vars (merged into existing), and an optional build/run. Default fails if the project already exists; pass update_existing: true to upsert. To save settings without building or touching the container, pass run: false. Omitted fields keep their saved values. When run: true (default), waits for the full Docker build/pull and start, which can take minutes for large images. Returns metadata and a stable run_id in structuredContent, with build output as text. Use moor_run_get(run_id) to poll or inspect the deployment. Errors are tagged by the failing step ([create], [update], [set_env], or [run]) and do not roll back earlier steps.",
      inputSchema: z.object({
        name: z
          .string()
          .regex(
            /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/,
            "name must start alphanumeric; allowed chars: a-z A-Z 0-9 _ -",
          )
          .describe(
            "Project name, not its ID (also the container suffix: moor-<name>). Rename projects in the dashboard.",
          ),
        github_url: z
          .string()
          .optional()
          .describe(
            "GitHub repo URL: host must be github.com or www.github.com, path must be /owner/repo (optional .git). Mutually exclusive with docker_image.",
          ),
        docker_image: z
          .string()
          .optional()
          .describe(
            "Docker image reference (e.g. nginx:latest). Mutually exclusive with github_url.",
          ),
        branch: z
          .string()
          .optional()
          .describe(
            "Git branch. Defaults to the repository's default branch for a new project, or to main when run is false.",
          ),
        dockerfile: z
          .string()
          .optional()
          .describe("Dockerfile path in the repo (API default: Dockerfile)"),
        domain: z
          .string()
          .optional()
          .describe("Public domain to route via Caddy. Pass an empty string to remove it."),
        domain_port: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Container port Caddy should forward to"),
        restart_policy: z
          .enum(["no", "on-failure", "always", "unless-stopped"])
          .optional()
          .describe("Docker restart policy (API default: unless-stopped)"),
        memory_limit_mb: z
          .number()
          .int()
          .min(6)
          .nullable()
          .optional()
          .describe(
            "Max RAM in MB (also caps swap to the same value). Min 6, max host total memory. Pass null on update to clear. Limits apply on container recreate, which deploy always does when run: true.",
          ),
        cpus: z
          .number()
          .min(0.001)
          .nullable()
          .optional()
          .describe(
            "Max CPU cores. Fractional OK (e.g. 0.5; min 0.001). Max host core count. Pass null on update to clear.",
          ),
        volumes: z
          .array(
            z.object({
              name: z.string().min(1),
              target: z.string().min(1),
            }),
          )
          .optional()
          .describe(
            "Named Docker volumes to attach. Each entry becomes a per-project volume (stored as moor-<project>-<name>) and mounts at the given target on container recreate. On update_existing, additions only — no removals. Data survives container/project rebuilds unless explicitly purged via moor_project_delete with confirm_name (purge_volumes is a separate flag).",
          ),
        env: z
          .record(z.string(), z.string())
          .optional()
          .describe(
            "Env vars to MERGE into existing project envs. Omit to leave envs untouched. Pass {} for an explicit no-op. Use moor_env_delete to remove keys.",
          ),
        source_credential_id: z
          .number()
          .int()
          .positive()
          .nullable()
          .optional()
          .describe(
            "For github_url projects: pin the source credential row (created via moor_source_credential_add). Build path synthesizes the credentialed clone URL in memory; secret never gets stored on the project row. Pass null to detach without switching source type. Ignored when docker_image is set. Save-time validation is structural only (id exists); host-mismatch / not-active is enforced at build time so configuration can survive transient credential outages.",
          ),
        command: z
          .array(z.string())
          .nullable()
          .optional()
          .describe(
            'Override the image default command (Docker Cmd) as an argv array, e.g. ["tunnel","run"]. Lets a stock image (e.g. cloudflare/cloudflared) run a custom command with no throwaway Dockerfile. Omit to keep the image default; pass [] or null to clear. Applies on the recreate the run step performs.',
          ),
        entrypoint: z
          .array(z.string())
          .nullable()
          .optional()
          .describe(
            "Override the image ENTRYPOINT as an argv array. Omit to keep the image default; pass [] or null to clear. Applies on container recreate.",
          ),
        files: z
          .array(
            z.object({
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
                  "Name of a project env var to source the contents from at create time, so a secret (TLS key, token) lives in the env store rather than in plaintext here. Provide exactly one of content or env_ref.",
                ),
              mode: z
                .string()
                .optional()
                .describe(
                  "Octal permission string for the tar header, e.g. '0600'. Default '0644'.",
                ),
            }),
          )
          .optional()
          .describe(
            "Declarative files to inject into the container before it starts, written on every recreate (additions/updates only — moor_deploy never removes files; use moor_file_remove in the full profile). Each file's path identifies it; re-deploying the same path updates its content. Honors the octal mode in the tar header (e.g. 0600 for a key).",
          ),
        run: z
          .boolean()
          .optional()
          .default(true)
          .describe(
            "Build/pull and start after create/update. Default true. Setting false saves the settings and leaves the container untouched: domain and domain_port changes apply right away; a new source, source credential, branch, or Dockerfile applies on moor_rebuild; other changes apply on moor_restart. If a deployment is running for the project, the save waits for it to finish; if this call times out meanwhile, the save still applies.",
          ),
        wait: z
          .boolean()
          .optional()
          .default(true)
          .describe(
            "Wait for the deployment to finish. Default true. Set false to return as soon as run_id is available, then poll with moor_run_get.",
          ),
        update_existing: z
          .boolean()
          .optional()
          .default(false)
          .describe(
            "Allow updating a project that already exists. Default false (create-only). A name that matches no project still creates one.",
          ),
      }),
    },
    async (input) => {
      const { wait, ...deployInput } = input;
      const response = await apiResponse.post(
        "/api/deploy",
        wait === false ? { ...deployInput, wait: false } : deployInput,
      );
      if (!response.ok) {
        const structured = await readStructuredApiError(response);
        if (structured) {
          return {
            content: [
              {
                type: "text",
                text: `deploy failed: code=${structured.code} message=${structured.message}`,
              },
            ],
            structuredContent: structured,
            isError: true,
          };
        }
        throw new Error(await readErrorMessage(response));
      }
      let logs = "";
      let error: string | undefined;
      let structuredError: { code: string; message: string } | undefined;
      let deploy: DeploySummary | undefined;
      let run: SseReadResult["run"];
      if (response.status === 202) {
        const accepted = await readJsonResponse(response, "/api/deploy", AcceptedDeploySchema);
        deploy = accepted;
        run = accepted;
      } else {
        ({ logs, error, structuredError, deploy, run } = await readSSE(response, {
          stopAfterRun: wait === false,
        }));
      }
      if (!deploy) throw new Error("Deploy response did not include project metadata");
      if (error && !structuredError) throw new Error(`[run] ${error}`);

      const lines: string[] = [];
      lines.push(
        `${deploy.action === "created" ? "Created" : "Updated"} project ${deploy.project_name} (id=${deploy.project_id}).`,
      );
      if (deploy.env_keys.length > 0) {
        lines.push(`Merged ${deploy.env_keys.length} env var(s): ${deploy.env_keys.join(", ")}.`);
      }
      if (!deploy.run) {
        if (deploy.env_changes_pending_restart) {
          lines.push(
            "Note: project is running; env changes will not take effect until the next run or restart.",
          );
        }
      } else if (wait === false && run) {
        lines.push("");
        lines.push(`Deployment accepted as run ${run.run_id}. Poll it with moor_run_get.`);
      } else {
        lines.push("");
        if (run) lines.push(`Deployment run id: ${run.run_id}. Use moor_run_get to poll it.`);
        lines.push("Build/run output:");
        lines.push(logs || "(no output)");
      }
      if (structuredError) {
        lines.push("");
        lines.push(`Failed: code=${structuredError.code} message=${structuredError.message}`);
        return {
          content: [{ type: "text", text: lines.join("\n") }],
          structuredContent: { ...structuredError, project_id: deploy.project_id },
          isError: true,
        };
      }
      return {
        content: [{ type: "text", text: lines.join("\n") }],
        structuredContent: {
          success: true,
          ...deploy,
          ...(run ? { run_id: run.run_id } : {}),
          ...(wait === false && run ? { waited: false } : {}),
        },
      };
    },
  );
}

function renderDeployPreflight(plan: z.infer<typeof DeployPreflightPlanSchema>): string {
  const lines = [
    `Deployment ${plan.ready ? "ready" : "blocked"}: ${plan.project_name} (${plan.action})`,
    `Project id: ${plan.project_id ?? "new"}`,
    ...plan.checks.map((check) =>
      check.ok
        ? `${check.name}: ${check.message ?? "ok"}`
        : `${check.name}: failed (${check.code ?? "unknown"})`,
    ),
  ];
  if (plan.blockers.length > 0) {
    lines.push("Blockers:");
    for (const blocker of plan.blockers) lines.push(`- ${blocker.message}`);
  }
  if (plan.next_action) lines.push(`Next: ${plan.next_action}`);
  return lines.join("\n");
}
