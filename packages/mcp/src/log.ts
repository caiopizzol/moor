function formatObject(value: object): string {
  try {
    return JSON.stringify(value) ?? Object.prototype.toString.call(value);
  } catch {
    return Object.prototype.toString.call(value);
  }
}

export function formatLogValue(value: unknown): string {
  if (value instanceof Error) return value.stack ?? value.message;
  switch (typeof value) {
    case "string":
      return value;
    case "number":
    case "boolean":
    case "bigint":
    case "symbol":
    case "undefined":
      return String(value);
    case "function":
      return `[Function ${value.name || "anonymous"}]`;
    case "object":
      return value === null ? "null" : formatObject(value);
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
