import { apiDelete, apiGet } from "../client";
import { parseArguments } from "../project-arguments";
import { resolveProject } from "../project-response";
import {
  type CommandOutput,
  defaultCommandOutput,
  isRecord,
  requestJson,
  writeError,
} from "../protocol";

const RECREATE = `Changes apply when the container is next created: moor restart, moor rebuild,
or a deploy that runs the app.`;

const VOLUME_USAGE = `Usage:
  moor volume list <project> [--json]
  moor volume remove <project> <name> [--json]

Remove detaches a named volume from the project. The Docker volume and its data
are kept. To delete the data, run docker volume rm <docker_name> on the server,
using the name that volume list prints.
${RECREATE}
Add volumes with moor project deploy --volume.`;

const FILE_USAGE = `Usage:
  moor file list <project> [--json]
  moor file remove <project> <path> [--json]

List shows each file's path, mode and source (inline or an env var), never its contents.
Remove stops Moor writing the file, and cannot be undone: inline contents are lost.
A running container keeps its copy until it is next created.
${RECREATE}
Add files with moor project deploy --files.`;

type Entry = { id: number; key: string; fields: Record<string, string | number | null> };

type Storage = {
  usage: string;
  resource: "volumes" | "files";
  key: "Volume name" | "File path";
  noun: "Volume" | "File";
  parse: (value: unknown) => Entry | undefined;
  line: (entry: Entry) => string;
  removed: (entry: Entry, project: string) => string;
};

const volumes: Storage = {
  usage: VOLUME_USAGE,
  resource: "volumes",
  key: "Volume name",
  noun: "Volume",
  parse: (value) =>
    isRecord(value) &&
    typeof value.id === "number" &&
    typeof value.name === "string" &&
    typeof value.target === "string" &&
    typeof value.docker_name === "string"
      ? {
          id: value.id,
          key: value.name,
          fields: {
            id: value.id,
            name: value.name,
            target: value.target,
            docker_name: value.docker_name,
          },
        }
      : undefined,
  line: ({ key, fields }) => `${key}\t${fields.target}\t${fields.docker_name}`,
  removed: ({ key, fields }, project) =>
    `Removed volume ${key} from ${project}. Docker volume ${fields.docker_name} and its data are kept.`,
};

const files: Storage = {
  usage: FILE_USAGE,
  resource: "files",
  key: "File path",
  noun: "File",
  parse: (value) =>
    isRecord(value) &&
    typeof value.id === "number" &&
    typeof value.path === "string" &&
    typeof value.mode === "string" &&
    (value.source === "inline" || value.source === "env") &&
    (value.env_ref === null || typeof value.env_ref === "string")
      ? {
          id: value.id,
          key: value.path,
          fields: {
            id: value.id,
            path: value.path,
            mode: value.mode,
            source: value.source,
            env_ref: value.env_ref,
          },
        }
      : undefined,
  line: ({ key, fields }) =>
    `${key}\t${fields.mode}\t${fields.source === "inline" ? "inline" : `env:${fields.env_ref}`}`,
  removed: ({ key }, project) =>
    `Removed file ${key} from ${project}. A running container keeps its copy until it is next created.`,
};

export function volumeCommand(args: string[], output: CommandOutput = defaultCommandOutput) {
  return storageCommand(volumes, args, output);
}

export function fileCommand(args: string[], output: CommandOutput = defaultCommandOutput) {
  return storageCommand(files, args, output);
}

async function storageCommand(
  storage: Storage,
  args: string[],
  output: CommandOutput,
): Promise<number> {
  const verb = args[0];
  if (verb === "--help" || verb === "-h") {
    output.stdout(`${storage.usage}\n`);
    return 0;
  }
  if (verb !== "list" && verb !== "remove") {
    writeError(output, "Expected list or remove; see --help", args.includes("--json"));
    return 1;
  }
  const parsed = parseArguments(args.slice(1), storage.usage, output, {
    positionals: verb === "list" ? ["Project"] : ["Project", storage.key],
  });
  if (typeof parsed === "number") return parsed;
  const { json } = parsed;
  const [selector = "", key] = parsed.positionals;

  const project = await resolveProject(selector, json, output);
  if (!project) return 1;
  const path = `/api/projects/${project.id}/${storage.resource}`;
  const listed = await requestJson(
    () => apiGet(path),
    json,
    `Failed to list ${storage.resource}`,
    output,
  );
  if (!listed.ok) return 1;
  const entries = Array.isArray(listed.value) ? listed.value.map(storage.parse) : undefined;
  if (!entries?.every((entry) => entry !== undefined)) {
    writeError(output, `Invalid ${storage.resource} response`, json);
    return 1;
  }

  if (key === undefined) {
    if (json) output.stdout(`${JSON.stringify(entries.map(({ fields }) => fields))}\n`);
    else if (entries.length === 0) output.stdout(`No ${storage.resource} on ${project.name}.\n`);
    else output.stdout(`${entries.map(storage.line).join("\n")}\n`);
    return 0;
  }

  const entry = entries.find((candidate) => candidate.key === key);
  if (!entry) {
    writeError(output, `${storage.noun} "${key}" not found on project ${project.name}`, json);
    return 1;
  }
  const removed = await requestJson(
    () => apiDelete(`${path}/${entry.id}`),
    json,
    `Failed to remove ${storage.noun.toLowerCase()} ${key}`,
    output,
  );
  if (!removed.ok) return 1;
  output.stdout(
    json
      ? `${JSON.stringify({ ...(isRecord(removed.value) ? removed.value : {}), removed: entry.fields, project: project.name })}\n`
      : `${storage.removed(entry, project.name)}\n`,
  );
  return 0;
}
