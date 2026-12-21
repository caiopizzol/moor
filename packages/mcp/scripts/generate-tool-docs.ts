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

import { advancedTools, coreTools } from "../src/tools/catalog";
import type { ToolContext } from "../src/tools/context";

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

function capture(groups: typeof coreTools) {
  return groups.map(({ name, register }) => {
    const tools: CapturedTool[] = [];
    register(new CaptureServer(tools), stubClient);
    return { name, tools };
  });
}

const core = capture(coreTools);
const advanced = capture(advancedTools);
const coreCount = core.reduce((count, group) => count + group.tools.length, 0);
const total = advanced.reduce((count, group) => count + group.tools.length, coreCount);

function renderMarkdown(): string {
  const lines = [
    `The default \`core\` profile exposes ${coreCount} tools. The \`full\` profile includes all ${total} tools.`,
    "",
  ];
  for (const category of [
    { title: "Core agent loop", groups: core },
    { title: "Advanced administration (full only)", groups: advanced },
  ]) {
    lines.push(`### ${category.title}`, "");
    lines.push("| Group | Tool | Title | Description |");
    lines.push("| --- | --- | --- | --- |");
    for (const { name, tools } of category.groups) {
      for (const t of tools) {
        const desc = t.description.replace(/\|/g, "\\|");
        const title = t.title.replace(/\|/g, "\\|");
        lines.push(`| ${name} | \`${t.name}\` | ${title} | ${desc} |`);
      }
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
  writeLog(`Wrote ${total} tools to README.md.`);
}

import { writeError, writeLog } from "../src/log";
