import { describe, expect, test } from "bun:test";
import { TailBuffer } from "./output-cap";

const enc = new TextEncoder();

describe("TailBuffer", () => {
  test("preserves the full output when under cap", () => {
    const b = new TailBuffer(64);
    b.appendBytes(enc.encode("hello "));
    b.appendBytes(enc.encode("world"));
    expect(b.tail).toBe("hello world");
    expect(b.totalBytes).toBe(11);
  });

  test("keeps the last N bytes when output exceeds cap", () => {
    const b = new TailBuffer(8);
    b.appendBytes(enc.encode("0123456789ABCDEF"));
    expect(b.tail).toBe("89ABCDEF");
    expect(b.totalBytes).toBe(16);
  });

  test("invalid UTF-8 stays within the cap once it is stored as text", () => {
    const b = new TailBuffer(8);
    b.appendBytes(new Uint8Array(20).fill(0xff));
    expect(b.tail).toBe("\ufffd\ufffd");
    expect(b.totalBytes).toBe(20);
  });

  test("incoming chunk larger than cap is truncated to its own tail", () => {
    const b = new TailBuffer(4);
    b.appendBytes(enc.encode("1234567890"));
    expect(b.tail).toBe("7890");
    expect(b.totalBytes).toBe(10);
  });

  test("never returns a string starting with a UTF-8 continuation byte", () => {
    const b = new TailBuffer(5);

    b.appendBytes(enc.encode("héllo"));
    expect(b.tail).toBe("éllo");
    expect(b.totalBytes).toBe(6);
  });

  test("trim aligns to UTF-8 codepoint boundary when cut mid-sequence", () => {
    const b = new TailBuffer(4);

    b.appendBytes(enc.encode("héllo"));
    expect(b.tail).toBe("llo");
    expect(b.totalBytes).toBe(6);

    expect(b.tail.charCodeAt(0)).not.toBe(0xfffd);
  });

  test("appends across many small chunks remain bounded by cap", () => {
    const b = new TailBuffer(16);
    for (let i = 0; i < 1000; i++) b.appendBytes(enc.encode("ab"));
    expect(b.tail.length).toBeLessThanOrEqual(16);
    expect(b.tail).toBe("abababababababab");
    expect(b.totalBytes).toBe(2000);
  });

  test("tracks total bytes correctly regardless of truncation", () => {
    const b = new TailBuffer(4);
    b.appendBytes(enc.encode("abc"));
    b.appendBytes(enc.encode("def"));
    b.appendBytes(enc.encode("ghi"));
    expect(b.totalBytes).toBe(9);
    expect(b.tail).toBe("fghi");
  });

  test("default cap is 64 KiB", () => {
    const b = new TailBuffer();
    const big = new Uint8Array(100_000).fill(0x41);
    b.appendBytes(big);
    expect(b.tail.length).toBe(64 * 1024);
    expect(b.totalBytes).toBe(100_000);
  });

  test("trims an incomplete trailing 2-byte sequence", () => {
    const b = new TailBuffer(16);
    b.appendBytes(enc.encode("ok"));
    b.appendBytes(new Uint8Array([0xc3]));
    expect(b.tail).toBe("ok");
    expect(b.tail).not.toContain("\ufffd");

    b.appendBytes(new Uint8Array([0xa9]));
    expect(b.tail).toBe("oké");
  });

  test("trims an incomplete trailing 3-byte sequence", () => {
    const b = new TailBuffer(16);
    b.appendBytes(enc.encode("hi "));

    b.appendBytes(new Uint8Array([0xe2, 0x82]));
    expect(b.tail).toBe("hi ");
    expect(b.tail).not.toContain("\ufffd");
    b.appendBytes(new Uint8Array([0xac]));
    expect(b.tail).toBe("hi €");
  });

  test("trims an incomplete trailing 4-byte sequence", () => {
    const b = new TailBuffer(16);
    b.appendBytes(enc.encode("hi "));

    b.appendBytes(new Uint8Array([0xf0, 0x9f, 0x8c]));
    expect(b.tail).toBe("hi ");
    b.appendBytes(new Uint8Array([0x8d]));
    expect(b.tail).toBe("hi 🌍");
  });

  test("keeps a complete trailing multi-byte codepoint", () => {
    const b = new TailBuffer(16);
    b.appendBytes(enc.encode("café"));

    expect(b.tail).toBe("café");
  });
});
