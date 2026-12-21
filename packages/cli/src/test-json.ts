export function parseJsonRecord(text: string): Record<string, unknown> {
  const value = parseJsonUnknown(text);
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("expected JSON object");
  }
  return Object.fromEntries(Object.entries(value));
}

export function parseJsonUnknown(text: string): unknown {
  return Bun.YAML.parse(text);
}
