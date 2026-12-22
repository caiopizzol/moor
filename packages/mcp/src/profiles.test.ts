import { expect, test } from "bun:test";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { z } from "zod";

const core = [
  "moor_status",
  "moor_project_get",
  "moor_deploy_preflight",
  "moor_deploy",
  "moor_logs",
  "moor_rebuild",
  "moor_restart",
  "moor_runs",
  "moor_run_get",
  "moor_run_stop",
  "moor_exec",
  "moor_env_list",
  "moor_env_set",
  "moor_cron_list",
  "moor_cron_create",
  "moor_cron_update",
  "moor_cron_delete",
  "moor_cron_run",
  "moor_env_delete",
  "moor_source_credentials_list",
  "moor_source_credential_get",
  "moor_source_credential_add",
  "moor_source_credential_update",
  "moor_source_credential_delete",
  "moor_source_credential_check",
  "moor_project_delete",
  "moor_stats",
  "moor_project_history",
  "moor_cleanup_plan",
  "moor_cleanup_execute",
];
const advanced = [
  "moor_project_create",
  "moor_project_update",
  "moor_exec_async",
  "moor_exec_status",
  "moor_exec_stop",
  "moor_volume_list",
  "moor_volume_add",
  "moor_volume_remove",
  "moor_file_set",
  "moor_file_list",
  "moor_file_remove",
  "moor_dns_check",
  "moor_registry_credentials_list",
  "moor_registry_credential_get",
  "moor_registry_credential_add",
  "moor_registry_credential_update",
  "moor_registry_credential_delete",
  "moor_drain_status",
  "moor_drain_enable",
  "moor_drain_disable",
  "moor_db_backup",
  "moor_project_stats",
  "moor_update_status",
  "moor_update_apply",
  "moor_update_audit",
];

const reply = z.object({
  id: z.number(),
  result: z.unknown().optional(),
  error: z.object({ message: z.string() }).optional(),
});
const toolList = z.object({ tools: z.array(z.looseObject({ name: z.string() })) });

function start(profile?: string) {
  return Bun.spawn({
    cmd: [
      process.execPath,
      "--no-env-file",
      "-e",
      `
      globalThis.fetch = async url => Response.json(
        String(url).endsWith("/registry-credentials") ? { rows: [] } : []
      );
      await import("./index.ts");
    `,
    ],
    cwd: import.meta.dir,
    env: { MOOR_URL: "https://moor.invalid", MOOR_API_KEY: "test", MOOR_MCP_PROFILE: profile },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 5000,
  });
}

for (const profile of [undefined, "", "core", "full"]) {
  const label = profile === "" ? "empty" : (profile ?? "default");
  test(`MCP ${label} profile lists and serves the expected tools`, async () => {
    const child = start(profile);
    const lines = createInterface({ input: Readable.from(child.stdout) });
    const responses = lines[Symbol.asyncIterator]();

    async function send(message: object) {
      await child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
      await child.stdin.flush();
    }

    async function request(id: number, method: string, params?: object) {
      await send({ id, method, params });
      const line = await responses.next();
      if (line.done) throw new Error(`MCP closed before replying to ${method}`);
      const response = reply.parse(JSON.parse(line.value));
      expect(response.id).toBe(id);
      return response;
    }

    try {
      const init = await request(0, "initialize", {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "moor-profile-test", version: "1.0.0" },
      });
      expect(init.result).toMatchObject({
        serverInfo: { name: "moor" },
        capabilities: { tools: {} },
      });
      await send({ method: "notifications/initialized" });

      const { tools } = toolList.parse((await request(1, "tools/list")).result);
      const expected = profile === "full" ? [...core, ...advanced] : core;
      expect(tools.map((tool) => tool.name).sort()).toEqual([...expected].sort());
      const wrongProfileHints = tools
        .filter((tool) => core.includes(tool.name))
        .flatMap((tool) =>
          [...JSON.stringify(tool).matchAll(/(moor_[a-z_]+)( in the full profile)?/g)]
            .filter(([, name = "", hint]) => advanced.includes(name) !== Boolean(hint))
            .map(([text]) => `${tool.name}: ${text}`),
        );
      expect(wrongProfileHints).toEqual([]);
      const status = await request(2, "tools/call", { name: "moor_status", arguments: {} });
      expect(status.result).toMatchObject({ content: [{ type: "text", text: "[]" }] });
      const registry = await request(3, "tools/call", {
        name: "moor_registry_credentials_list",
        arguments: {},
      });
      if (profile === "full") {
        expect(registry.result).toMatchObject({ structuredContent: { rows: [] } });
      } else {
        expect(registry.error?.message).toContain("moor_registry_credentials_list not found");
      }
    } finally {
      await child.stdin.end();
      lines.close();
    }
    expect(await child.exited).toBe(0);
    expect(await new Response(child.stderr).text()).toBe("");
  });
}

test("invalid MCP profile fails on stderr before connecting", async () => {
  const child = start("admin");
  await child.stdin.end();
  expect(await child.exited).toBe(1);
  expect(await new Response(child.stdout).text()).toBe("");
  expect(await new Response(child.stderr).text()).toMatch(/MOOR_MCP_PROFILE.*core.*full/);
});
