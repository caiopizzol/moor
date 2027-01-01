import { BinaryReader, WireType } from "@bufbuild/protobuf/wire";

function* messages(data: Uint8Array): Generator<[number, Uint8Array]> {
  const reader = new BinaryReader(data);
  while (reader.pos < reader.len) {
    const [field, type] = reader.tag();
    if (type === WireType.LengthDelimited) yield [field, reader.bytes()];
    else reader.skip(type, field);
  }
}

export function buildKitProgress(trace: string, steps: Set<string>): string {
  const decoder = new TextDecoder();
  const vertex = 1;
  const log = 3;
  const warning = 4;
  let text = "";
  try {
    for (const [kind, data] of messages(Buffer.from(trace, "base64"))) {
      if (kind !== vertex && kind !== log && kind !== warning) continue;
      let name = "";
      let started = false;
      for (const [field, bytes] of messages(data)) {
        if (kind === vertex && field === 3) name = decoder.decode(bytes);
        if (kind === vertex && field === 5) started = true;
        if (kind === log && field === 4) text += decoder.decode(bytes);
        if (kind === warning && field === 3) text += "Warning: " + decoder.decode(bytes) + "\n";
      }
      if (started && !steps.has(name)) {
        steps.add(name);
        text += name + "\n";
      }
    }
  } catch {
    return "Could not decode BuildKit progress.\n";
  }
  return text;
}
