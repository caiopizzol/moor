import { type CommandOutput, writeError } from "./protocol";

export type ParsedArguments = {
  positionals: string[];
  json: boolean;
  flags: ReadonlySet<string>;
  values: ReadonlyMap<string, string>;
};

export function parseArguments(
  args: string[],
  usage: string,
  output: CommandOutput,
  spec: {
    positionals: readonly string[];
    booleans?: readonly string[];
    values?: readonly string[];
  },
): ParsedArguments | number {
  if (args.includes("--help") || args.includes("-h")) {
    output.stdout(`${usage}\n`);
    return 0;
  }
  const json = args.includes("--json");
  const flags = new Set<string>();
  const values = new Map<string, string>();
  const positionals: string[] = [];
  let unknown: string | undefined;
  let valueError: string | undefined;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === undefined || arg === "--json") continue;
    const inline = spec.values?.find((option) => arg.startsWith(`${option}=`));
    if (spec.booleans?.includes(arg)) flags.add(arg);
    else if (inline !== undefined) {
      if (values.has(inline)) valueError ??= `${inline} may be used only once`;
      else values.set(inline, arg.slice(inline.length + 1));
    } else if (spec.values?.includes(arg)) {
      const value = args[index + 1];
      if (values.has(arg)) valueError ??= `${arg} may be used only once`;
      else if (value === undefined) valueError ??= `${arg} requires a value`;
      else if (value.startsWith("--"))
        valueError ??= `${arg} requires a value; write ${arg}=<value> if it starts with --`;
      else values.set(arg, value);
      if (value !== undefined && !value.startsWith("--")) index++;
    } else if (arg.startsWith("-")) unknown ??= arg;
    else positionals.push(arg);
  }
  const missing = spec.positionals.find((_, index) => !positionals[index]);
  const extra = positionals[spec.positionals.length];
  const error =
    valueError ??
    (unknown !== undefined
      ? `Unknown option: ${unknown}`
      : extra !== undefined
        ? `Unexpected argument: ${extra}`
        : missing !== undefined
          ? `${missing} is required`
          : undefined);
  if (error) {
    writeError(output, error, json);
    if (!json) output.stderr(`${usage}\n`);
    return 1;
  }
  return { positionals, json, flags, values };
}

export function parseProjectArguments(
  args: string[],
  usage: string,
  output: CommandOutput,
  booleanOptions: readonly string[] = [],
): { selector: string; json: boolean; flags: ReadonlySet<string> } | number {
  const parsed = parseArguments(args, usage, output, {
    positionals: ["Project"],
    booleans: booleanOptions,
  });
  if (typeof parsed === "number") return parsed;
  return { selector: parsed.positionals[0] ?? "", json: parsed.json, flags: parsed.flags };
}
