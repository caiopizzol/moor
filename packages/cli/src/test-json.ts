import { isRecord } from "./protocol";

export function parseJsonRecord(text: string): Record<string, unknown> {
  const value = parseJsonUnknown(text);
  if (!isRecord(value)) throw new Error("expected JSON object");
  return value;
}

export function parseJsonUnknown(text: string): unknown {
  const value: unknown = JSON.parse(text);
  return value;
}
