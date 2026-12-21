function formatLogValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) return value.stack ?? value.message;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function write(stream: NodeJS.WriteStream, values: unknown[]): void {
  stream.write(`${values.map(formatLogValue).join(" ")}\n`);
}

export function writeLog(...values: unknown[]): void {
  write(process.stdout, values);
}

export function writeWarn(...values: unknown[]): void {
  write(process.stderr, values);
}

export function writeError(...values: unknown[]): void {
  write(process.stderr, values);
}
