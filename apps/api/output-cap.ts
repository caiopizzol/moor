export const TAIL_CAP_BYTES = 64 * 1024;

export class TailBuffer {
  private readonly buf: Uint8Array;
  private size = 0;
  private total = 0;

  constructor(private readonly capBytes: number = TAIL_CAP_BYTES) {
    this.buf = new Uint8Array(capBytes * 2);
  }

  appendBytes(b: Uint8Array): void {
    this.total += b.length;

    if (b.length >= this.capBytes) {
      const slice = b.subarray(b.length - this.capBytes);
      this.buf.set(slice, 0);
      this.size = this.capBytes;
      this.alignToUtf8Start();
      return;
    }

    if (this.size + b.length > this.buf.length) {
      const keep = Math.min(this.size, this.capBytes);
      this.buf.copyWithin(0, this.size - keep, this.size);
      this.size = keep;
    }

    this.buf.set(b, this.size);
    this.size += b.length;

    if (this.size > this.capBytes) {
      const drop = this.size - this.capBytes;
      this.buf.copyWithin(0, drop, this.size);
      this.size -= drop;
    }

    this.alignToUtf8Start();
  }

  private byteAt(index: number): number {
    const byte = this.buf[index];
    if (byte === undefined) throw new RangeError(`TailBuffer index ${index} out of range`);
    return byte;
  }

  private alignToUtf8Start(): void {
    let i = 0;
    while (i < this.size && (this.byteAt(i) & 0xc0) === 0x80) i++;
    if (i > 0) {
      this.buf.copyWithin(0, i, this.size);
      this.size -= i;
    }
  }

  private utf8EndBoundary(): number {
    if (this.size === 0) return 0;

    let s = this.size - 1;
    while (s > 0 && (this.byteAt(s) & 0xc0) === 0x80) s--;
    const lead = this.byteAt(s);
    let expected: number;
    if ((lead & 0x80) === 0) expected = 1;
    else if ((lead & 0xe0) === 0xc0) expected = 2;
    else if ((lead & 0xf0) === 0xe0) expected = 3;
    else if ((lead & 0xf8) === 0xf0) expected = 4;
    else expected = 1;
    return this.size - s >= expected ? this.size : s;
  }

  get tail(): string {
    const decoder = new TextDecoder("utf-8", { fatal: false });
    const text = decoder.decode(this.buf.subarray(0, this.utf8EndBoundary()));
    const encoded = Buffer.from(text);
    let start = encoded.length - this.capBytes;
    if (start <= 0) return text;
    while (((encoded[start] ?? 0) & 0xc0) === 0x80) start++;
    return decoder.decode(encoded.subarray(start));
  }

  get totalBytes(): number {
    return this.total;
  }
}
