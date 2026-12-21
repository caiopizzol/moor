import { expect, test } from "bun:test";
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
];
const advanced = [
  "moor_project_create",
  "moor_project_update",
  "moor_project_delete",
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
  "moor_stats",
  "moor_drain_status",
  "moor_drain_enable",
  "moor_drain_disable",
  "moor_db_backup",
  "moor_project_stats",
  "moor_project_history",
  "moor_update_status",
  "moor_update_apply",
  "moor_update_audit",
  "moor_cleanup_plan",
  "moor_cleanup_execute",
];

const reply = z.object({
  id: z.number(),
  result: z.unknown().optional(),
  error: z.object({ message: z.string() }).optional(),
});
const toolList = z.object({ tools: z.array(z.object({ name: z.string() })) });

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

async function readLine(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<unknown> {
  let text = "";
  const decoder = new TextDecoder();
  while (true) {
    const { done, value } = await reader.read();
    if (done) throw new Error("MCP subprocess closed before replying");
    text += decoder.decode(value, { stream: true });
    const newline = text.indexOf("\n");
    if (newline !== -1) return JSON.parse(text.slice(0, newline));
  }
}

async function runProfile(profile?: string) {
  const child = start(profile);
  const reader = child.stdout.getReader();
  const replies: unknown[] = [];
  await child.stdin.write(
    `${JSON.stringify({
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "moor-profile-test", version: "1.0.0" },
      },
    })}\n`,
  );
  replies.push(await readLine(reader));
  await child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  for (const request of [
    { id: 1, method: "tools/list" },
    { id: 2, method: "tools/call", params: { name: "moor_status", arguments: {} } },
    {
      id: 3,
      method: "tools/call",
      params: { name: "moor_registry_credentials_list", arguments: {} },
    },
  ]) {
    await child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...request })}\n`);
    replies.push(await readLine(reader));
  }
  await child.stdin.end();
  const exitCode = await child.exited;
  const stderr = await new Response(child.stderr).text();
  return { exitCode, replies: replies.map((item) => reply.parse(item)), stderr };
}

for (const profile of [undefined, "", "core", "full"]) {
  test(`MCP ${profile || "default"} profile lists and serves the expected tools`, async () => {
    const result = await runProfile(profile);
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    const [, ...replies] = result.replies;
    const { tools } = toolList.parse(replies.find((item) => item.id === 1)?.result);
    const expected = profile === "full" ? [...core, ...advanced] : core;
    expect(tools.map((tool) => tool.name).sort()).toEqual([...expected].sort());
    expect(replies.find((item) => item.id === 2)?.result).toMatchObject({
      content: [{ type: "text", text: "[]" }],
    });
    const registry = replies.find((item) => item.id === 3);
    if (profile === "full") {
      expect(registry?.result).toMatchObject({ structuredContent: { rows: [] } });
    } else {
      expect(registry?.error?.message).toContain("moor_registry_credentials_list not found");
    }
  });
}

test("invalid MCP profile fails on stderr before connecting", () => {
  const result = Bun.spawnSync({
    cmd: [process.execPath, "--no-env-file", "-e", 'await import("./index.ts")'],
    cwd: import.meta.dir,
    env: { MOOR_URL: "https://moor.invalid", MOOR_API_KEY: "test", MOOR_MCP_PROFILE: "admin" },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(result.exitCode).toBe(1);
  expect(result.stdout.toString()).toBe("");
  expect(result.stderr.toString()).toMatch(/MOOR_MCP_PROFILE.*core.*full/);
});
