export function tailUtf8(
  s: string,
  maxBytes: number,
): { tail: string; storedBytes: number; trimmed: boolean } {
  const bytes = new TextEncoder().encode(s);
  const storedBytes = bytes.length;
  if (storedBytes <= maxBytes) return { tail: s, storedBytes, trimmed: false };
  if (maxBytes === 0) return { tail: "", storedBytes, trimmed: true };

  let start = storedBytes - maxBytes;
  while (isContinuationByte(bytes[start])) start++;
  return {
    tail: new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(start)),
    storedBytes,
    trimmed: true,
  };
}

function isContinuationByte(byte: number | undefined): boolean {
  return byte !== undefined && (byte & 0xc0) === 0x80;
}
