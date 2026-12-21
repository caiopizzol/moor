export type TarEntry = {
  name: string;
  content: string | Uint8Array;

  mode: number;
};

const BLOCK_SIZE = 512;
const NAME_FIELD = 100;
const PREFIX_FIELD = 155;

function writeOctal(buf: Uint8Array, offset: number, fieldLength: number, value: number): void {
  const digits = fieldLength - 1;
  const text = value.toString(8).padStart(digits, "0");
  for (let i = 0; i < digits; i++) buf[offset + i] = text.charCodeAt(i);
  buf[offset + digits] = 0;
}

function writeString(buf: Uint8Array, offset: number, fieldLength: number, value: string): void {
  for (let i = 0; i < value.length && i < fieldLength; i++) {
    buf[offset + i] = value.charCodeAt(i) & 0xff;
  }
}

export function splitUstarName(name: string): { name: string; prefix: string } {
  if (name.length <= NAME_FIELD) return { name, prefix: "" };

  let slash = name.lastIndexOf("/", name.length - 1);
  while (slash > 0) {
    const head = name.slice(0, slash);
    const tail = name.slice(slash + 1);
    if (tail.length <= NAME_FIELD && head.length <= PREFIX_FIELD) {
      return { name: tail, prefix: head };
    }
    slash = name.lastIndexOf("/", slash - 1);
  }
  throw new Error(`tar: path too long to encode in ustar format: ${name}`);
}

function buildHeader(rawName: string, mode: number, size: number): Uint8Array {
  const { name, prefix } = splitUstarName(rawName);
  const header = new Uint8Array(BLOCK_SIZE);
  writeString(header, 0, NAME_FIELD, name);

  writeOctal(header, 100, 8, mode & 0o7777);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, 0);
  header[156] = 0x30;
  writeString(header, 257, 6, "ustar");
  header[263] = 0x30;
  header[264] = 0x30;
  writeString(header, 345, PREFIX_FIELD, prefix);

  for (let i = 0; i < 8; i++) header[148 + i] = 0x20;
  let sum = 0;
  for (let i = 0; i < BLOCK_SIZE; i++) sum += header[i];
  const chk = (sum & 0o777777).toString(8).padStart(6, "0");
  for (let i = 0; i < 6; i++) header[148 + i] = chk.charCodeAt(i);
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

function padToBlock(length: number): number {
  const rem = length % BLOCK_SIZE;
  return rem === 0 ? 0 : BLOCK_SIZE - rem;
}

export function buildTar(entries: TarEntry[]): Uint8Array {
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  for (const entry of entries) {
    const body = typeof entry.content === "string" ? encoder.encode(entry.content) : entry.content;
    chunks.push(buildHeader(entry.name, entry.mode, body.length));
    chunks.push(body);
    const pad = padToBlock(body.length);
    if (pad > 0) chunks.push(new Uint8Array(pad));
  }
  chunks.push(new Uint8Array(BLOCK_SIZE * 2));

  const total = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}
