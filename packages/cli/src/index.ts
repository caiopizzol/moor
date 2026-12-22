#!/usr/bin/env bun
import { writeError, writeLog } from "./log";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loginCommand, logoutCommand } from "./commands/login";
import { credentialCommand } from "./commands/credential";
import { cronCommand } from "./commands/cron";
import { deployCommand } from "./commands/deploy";
import { envCommand } from "./commands/env";
import { execCommand } from "./commands/exec";
import { historyCommand } from "./commands/history";
import { jobCommand } from "./commands/job";
import { logsCommand } from "./commands/logs";
import { mcpCommand } from "./commands/mcp";
import {
  PROJECT_USAGE,
  projectDeleteCommand,
  projectGetCommand,
  projectListCommand,
} from "./commands/project";
import { rebuildCommand } from "./commands/rebuild";
import { restartCommand } from "./commands/restart";
import { runCommand } from "./commands/run";
import { serverCommand } from "./commands/server";
import { startCommand } from "./commands/start";
import { statsCommand } from "./commands/stats";
import { statusCommand } from "./commands/status";
import { stopCommand } from "./commands/stop";
import { fileCommand, volumeCommand } from "./commands/storage";

const packageValue: unknown = JSON.parse(
  readFileSync(join(import.meta.dir, "..", "package.json"), "utf8"),
);
if (!isRecord(packageValue) || typeof packageValue.version !== "string") {
  throw new Error("CLI package version is missing");
}
const VERSION = packageValue.version;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function printHelp() {
  writeLog(`moor - CLI for Moor server management

Usage: moor <command> [options]

Commands:
  login <server-url>             Save a 30-day login using your admin password
  logout                         Revoke and remove the saved login
  status                          List all projects (human-readable alias)
  logs <project> [-f] [-n <lines>] [--json] View container logs
  rebuild <project> [--no-cache] [--json] Rebuild and restart from source
  restart <project> [--json]      Stop and start a container
  start <project> [--json]        Start a stopped app from its existing image
  stop <project> [--json]         Stop a container without deleting the project
  exec <project> [--json] -- <command> Run a shell command in a container
  env list <project> [--show-values] [--json] List environment variable names
  env set <project> [options]     Set environment variables
  env delete <project> <keys...> [--json] Remove environment variables
  stats [--json]                  Show server resource usage
  server drain <verb> [--json]    Inspect, enable, or disable server drain (see --help)
  server backup [--json]         Create a server-local database snapshot
  server update <status|audit|apply> Inspect or request a server self-update
  server cleanup <plan|execute>  Inspect or explicitly reclaim unused Docker resources
  history <project> [--hours N] [--json] Stored resource history + events (default 24h)
  run list <project> [--page N] [--json] List run summaries
  run get <id> [--tail-bytes N] [--json] Inspect a run and its stored output
  run stop <id> [--json]          Attempt deploy/cron run cancellation
  project list [--json]           List projects
  project get <name|id> [--json]  Get one project
  project deploy <name> [options] Create or update and optionally run a project
  project delete <name|id> --confirm <name> Delete a project for good (see --help)
  volume <list|remove> <project>  List or detach volumes; detaching keeps the data
  file <list|remove> <project>    List or remove injected files, without their contents
  credential <kind> <verb>        List, create, update, check, or delete credentials (see --help)
  cron <verb>                     List, create, update, delete, or trigger scheduled jobs
  job <verb>                      Start, inspect, or stop an async shell job
  mcp config --client <name>      Generate MCP client config snippet

Environment (override saved login; set both):
  MOOR_URL      Server URL (e.g. https://moor.example.com)
  MOOR_API_KEY  API key for authentication`);
}

const args = process.argv.slice(2);
const command = args[0];

switch (command) {
  case "login":
    process.exitCode = await loginCommand(args.slice(1));
    break;
  case "logout":
    process.exitCode = await logoutCommand(args.slice(1));
    break;
  case "server":
    process.exitCode = await serverCommand(args.slice(1));
    break;
  case "job":
    process.exitCode = await jobCommand(args.slice(1));
    break;
  case "cron":
    process.exitCode = await cronCommand(args.slice(1));
    break;
  case "volume":
    process.exitCode = await volumeCommand(args.slice(1));
    break;
  case "file":
    process.exitCode = await fileCommand(args.slice(1));
    break;
  case "credential":
    process.exitCode = await credentialCommand(args.slice(1));
    break;
  case "status":
    process.exitCode = await statusCommand(args.slice(1));
    break;
  case "logs":
    process.exitCode = await logsCommand(args.slice(1));
    break;
  case "rebuild":
    process.exitCode = await rebuildCommand(args.slice(1));
    break;
  case "restart":
    process.exitCode = await restartCommand(args.slice(1));
    break;
  case "exec":
    process.exitCode = await execCommand(args.slice(1));
    break;
  case "start":
    process.exitCode = await startCommand(args.slice(1));
    break;
  case "stop":
    process.exitCode = await stopCommand(args.slice(1));
    break;
  case "env":
    process.exitCode = await envCommand(args.slice(1));
    break;
  case "stats":
    process.exitCode = await statsCommand(args.slice(1));
    break;
  case "history":
    process.exitCode = await historyCommand(args.slice(1));
    break;
  case "run":
    process.exitCode = await runCommand(args.slice(1));
    break;
  case "project":
    if (args[1] === "list") process.exitCode = await projectListCommand(args.slice(2));
    else if (args[1] === "get") process.exitCode = await projectGetCommand(args.slice(2));
    else if (args[1] === "deploy") process.exitCode = await deployCommand(args.slice(2));
    else if (args[1] === "delete") process.exitCode = await projectDeleteCommand(args.slice(2));
    else if (args[1] === "--help" || args[1] === "-h") writeLog(PROJECT_USAGE);
    else {
      writeError(PROJECT_USAGE);
      process.exitCode = 1;
    }
    break;
  case "mcp":
    mcpCommand(args.slice(1));
    break;
  case undefined:
  case "--help":
  case "-h":
  case "help":
    printHelp();
    break;
  case "--version":
  case "-v":
    writeLog(VERSION);
    break;
  default:
    if (command) writeError(`Unknown command: ${command}\n`);
    printHelp();
    process.exit(command ? 1 : 0);
}
