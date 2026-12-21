#!/usr/bin/env bun

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { format } from "vite-plus/fmt";
import {
  McpServer,
  type RegisteredTool,
  type StandardSchemaWithJSON,
  type ToolAnnotations,
  type ToolCallback,
} from "@modelcontextprotocol/server";

import { registerCleanupTools } from "../src/tools/cleanup";
import type { ToolContext } from "../src/tools/context";
import { registerCredentialTools } from "../src/tools/credentials";
import { registerEnvTools } from "../src/tools/env";
import { registerExecTools } from "../src/tools/exec";
import { registerProjectTools } from "../src/tools/projects";
import { registerRunTools } from "../src/tools/runs";
import { registerServerTools } from "../src/tools/server";
import { registerUpdateTools } from "../src/tools/update";

type CapturedTool = { name: string; title: string; description: string };

class CaptureServer extends McpServer {
  constructor(private readonly sink: CapturedTool[]) {
    super({ name: "moor-docs", version: "0.0.0" });
  }

  override registerTool<
    OutputArgs extends StandardSchemaWithJSON,
    InputArgs extends StandardSchemaWithJSON | undefined = undefined,
  >(
    name: string,
    config: {
      title?: string;
      description?: string;
      inputSchema?: InputArgs;
      outputSchema?: OutputArgs;
      annotations?: ToolAnnotations;
      _meta?: Record<string, unknown>;
    },
    handler: ToolCallback<InputArgs>,
  ): RegisteredTool {
    this.sink.push({
      name,
      title: config.title ?? "",
      description: (config.description ?? "").replace(/\s+/g, " ").trim(),
    });
    return super.registerTool(name, config, handler);
  }
}

const stubClient: ToolContext = {
  apiResponse: {
    get: async () => new Response(),
    post: async () => new Response(),
    put: async () => new Response(),
    delete: async () => new Response(),
  },
  resolveProject: async () => {
    throw new Error("documentation generation does not call the client");
  },
  readErrorMessage: async () => "",
  readSSE: async () => ({ logs: "" }),
};

const domains: { name: string; register: typeof registerProjectTools }[] = [
  { name: "Projects", register: registerProjectTools },
  { name: "Deployments & runs", register: registerRunTools },
  { name: "Exec & terminal", register: registerExecTools },
  { name: "Environment, cron, volumes & files", register: registerEnvTools },
  { name: "Credentials & DNS", register: registerCredentialTools },
  { name: "Server & observability", register: registerServerTools },
  { name: "Self-update", register: registerUpdateTools },
  { name: "Cleanup", register: registerCleanupTools },
];

const CORE_TOOL_NAMES = new Set([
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
  "moor_env_delete",
  "moor_cron_list",
  "moor_cron_create",
  "moor_cron_update",
  "moor_cron_delete",
  "moor_cron_run",
  "moor_source_credentials_list",
  "moor_source_credential_get",
  "moor_source_credential_add",
  "moor_source_credential_update",
  "moor_source_credential_delete",
  "moor_source_credential_check",
]);

const sections: { domain: string; tools: CapturedTool[] }[] = [];
let total = 0;
for (const { name, register } of domains) {
  const tools: CapturedTool[] = [];
  register(new CaptureServer(tools), stubClient);
  sections.push({ domain: name, tools });
  total += tools.length;
}

function renderMarkdown(): string {
  const lines: string[] = [];
  lines.push(
    `The server registers ${total} tools. Regenerate this section with \`bun run docs\` after changing any tool.`,
  );
  lines.push("");
  const allTools = sections.flatMap(({ tools }) => tools);
  for (const category of [
    { title: "Core agent loop", tools: allTools.filter((tool) => CORE_TOOL_NAMES.has(tool.name)) },
    {
      title: "Advanced administration",
      tools: allTools.filter((tool) => !CORE_TOOL_NAMES.has(tool.name)),
    },
  ]) {
    lines.push(`### ${category.title}`);
    lines.push("");
    lines.push("| Tool | Title | Description |");
    lines.push("| --- | --- | --- |");
    for (const t of category.tools) {
      const desc = t.description.replace(/\|/g, "\\|");
      const title = t.title.replace(/\|/g, "\\|");
      lines.push(`| \`${t.name}\` | ${title} | ${desc} |`);
    }
    lines.push("");
  }
  return lines.join("\n").trimEnd();
}

const BEGIN = "<!-- BEGIN generated-tools (bun run docs) -->";
const END = "<!-- END generated-tools -->";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const readmePath = join(scriptDir, "..", "README.md");
const readme = readFileSync(readmePath, "utf8");

const beginIdx = readme.indexOf(BEGIN);
const endIdx = readme.indexOf(END);
if (beginIdx === -1 || endIdx === -1 || endIdx < beginIdx) {
  writeError(`Could not find generated-section markers in ${readmePath}.`);
  writeError(`Add these markers where the table should live:\n${BEGIN}\n${END}`);
  process.exit(1);
}

const before = readme.slice(0, beginIdx + BEGIN.length);
const after = readme.slice(endIdx);
const formatted = await format(readmePath, `${before}\n${renderMarkdown()}\n\n${after}`);
if (formatted.errors.length > 0) {
  throw new Error(formatted.errors.map((error) => error.message).join("\n"));
}
const next = formatted.code;

if (process.argv.includes("--check")) {
  if (next !== readme) {
    writeError("README tool table is stale. Run `bun run docs` and commit.");
    process.exit(1);
  }
  writeLog(`README tool table is up to date (${total} tools).`);
} else {
  writeFileSync(readmePath, next);
  writeLog(`Wrote ${total} tools across ${sections.length} domains to README.md.`);
}

import { writeError, writeLog } from "../src/log";
