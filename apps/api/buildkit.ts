import { BinaryReader, WireType } from "@bufbuild/protobuf/wire";

const TRACE = { vertex: 1, log: 3, warning: 4 };
const VERTEX = { digest: 1, name: 3, started: 5, completed: 6 };
const LOG = { vertex: 1, stream: 3, message: 4 };
const WARNING = { short: 3 };
const LINE_FEED = 10;
const CARRIAGE_RETURN = 13;
const SPACE = 32;
const MAX_UNFINISHED_BYTES = 64 * 1024;

const decode = (bytes: Uint8Array | undefined): string => new TextDecoder().decode(bytes);

function* messages(data: Uint8Array): Generator<[number, Uint8Array]> {
  const reader = new BinaryReader(data);
  while (reader.pos < reader.len) {
    const [field, type] = reader.tag();
    if (type === WireType.LengthDelimited) yield [field, reader.bytes()];
    else if (type === WireType.Varint) yield [field, Uint8Array.of(reader.uint32())];
    else reader.skip(type, field);
  }
}

export class BuildKitProgress {
  private readonly steps = new Set<string>();
  private readonly unfinishedLines = new Map<string, Buffer>();

  read(trace: string): string {
    let text = "";
    const completed: string[] = [];
    try {
      for (const [kind, data] of messages(Buffer.from(trace, "base64"))) {
        if (kind === TRACE.vertex) {
          const vertex = new Map(messages(data));
          const digest = decode(vertex.get(VERTEX.digest));
          if (vertex.has(VERTEX.started) && !this.steps.has(digest)) {
            this.steps.add(digest);
            text += decode(vertex.get(VERTEX.name)) + "\n";
          }
          if (vertex.has(VERTEX.completed)) completed.push(digest);
        } else if (kind === TRACE.log) {
          const log = new Map(messages(data));
          const source = `${decode(log.get(LOG.vertex))} ${log.get(LOG.stream)?.[0] ?? 0}`;
          text += this.finishedLines(source, log.get(LOG.message) ?? new Uint8Array());
        } else if (kind === TRACE.warning) {
          text += `Warning: ${decode(new Map(messages(data)).get(WARNING.short))}\n`;
        }
      }
    } catch {
      text += "Could not decode BuildKit progress.\n";
    }
    return text + completed.map((digest) => this.flush(digest)).join("");
  }

  flush(digest?: string): string {
    let text = "";
    for (const [source, line] of this.unfinishedLines) {
      if (digest !== undefined && !source.startsWith(`${digest} `)) continue;
      this.unfinishedLines.delete(source);
      text += decode(line) + "\n";
    }
    return text;
  }

  private finishedLines(source: string, chunk: Uint8Array): string {
    const output = Buffer.concat([this.unfinishedLines.get(source) ?? Buffer.alloc(0), chunk]);
    let end = Math.max(output.lastIndexOf(LINE_FEED), output.lastIndexOf(CARRIAGE_RETURN)) + 1;
    if (output.length - end > MAX_UNFINISHED_BYTES) {
      const afterSpace = output.lastIndexOf(SPACE) + 1;
      end = afterSpace > end ? afterSpace : output.length;
    }
    if (end < output.length) this.unfinishedLines.set(source, output.subarray(end));
    else this.unfinishedLines.delete(source);
    return decode(output.subarray(0, end));
  }
}
