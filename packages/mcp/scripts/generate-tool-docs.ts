#!/usr/bin/env bun
// Generates the tool reference table embedded in packages/mcp/README.md.
//
// Approach: runtime import, no live server needed. Each register*Tools function
// only touches its `client` argument inside tool handler closures, never at
// registration time, so we call them with a stub client and a stub server that
// records the name + title + description passed to registerTool. This keeps the
// docs in lockstep with the actual registrations (single source of truth) rather
// than re-parsing source with brittle regexes.
//
// Run: bun run scripts/generate-tool-docs.ts        (rewrites README section)
//      bun run scripts/generate-tool-docs.ts --check (fails if README is stale)

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { format } from "vite-plus/fmt";

import { advancedTools, coreTools } from "../src/tools/catalog";
import type { ToolContext } from "../src/tools/context";

type CapturedTool = { name: string; title: string; description: string };

// Minimal stand-in for McpServer: records each registration. The register
// functions type their first arg as McpServer, so we cast at the call site.
function makeCaptureServer(sink: CapturedTool[]) {
  return {
    registerTool(name: string, config: { title?: string; description?: string }): void {
      sink.push({
        name,
        title: config.title ?? "",
        description: (config.description ?? "").replace(/\s+/g, " ").trim(),
      });
    },
  };
}

// The register functions never call into the client during registration, so an
// empty stub is enough to collect metadata.
const stubClient = {} as ToolContext;

function capture(groups: typeof coreTools) {
  return groups.map(({ name, register }) => {
    const tools: CapturedTool[] = [];
    register(makeCaptureServer(tools) as never, stubClient);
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
    for (const { name, tools } of category.groups) {
      lines.push(`#### ${name}`, "");
      lines.push("| Tool | Title | Description |");
      lines.push("| --- | --- | --- |");
      for (const t of tools) {
        const desc = t.description.replace(/\|/g, "\\|");
        const title = t.title.replace(/\|/g, "\\|");
        lines.push(`| \`${t.name}\` | ${title} | ${desc} |`);
      }
      lines.push("");
    }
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
  console.error(`Could not find generated-section markers in ${readmePath}.`);
  console.error(`Add these markers where the table should live:\n${BEGIN}\n${END}`);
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
    console.error("README tool table is stale. Run `bun run docs` and commit.");
    process.exit(1);
  }
  console.log(`README tool table is up to date (${total} tools).`);
} else {
  writeFileSync(readmePath, next);
  console.log(`Wrote ${total} tools to README.md.`);
}
