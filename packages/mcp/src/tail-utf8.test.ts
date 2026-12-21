import { describe, expect, test } from "bun:test";
import { tailUtf8 } from "./tail-utf8";

describe("tailUtf8", () => {
  test("returns the string unchanged when under maxBytes", () => {
    const r = tailUtf8("hello", 100);
    expect(r.tail).toBe("hello");
    expect(r.storedBytes).toBe(5);
    expect(r.trimmed).toBe(false);
  });

  test("returns the last maxBytes bytes for ASCII input", () => {
    const r = tailUtf8("0123456789", 4);
    expect(r.tail).toBe("6789");
    expect(r.storedBytes).toBe(10);
    expect(r.trimmed).toBe(true);
  });

  test("returns an empty string when maxBytes is 0", () => {
    const r = tailUtf8("hello", 0);
    expect(r.tail).toBe("");
    expect(r.storedBytes).toBe(5);
    expect(r.trimmed).toBe(true);
  });

  test("preserves complete trailing multi-byte codepoints", () => {
    const r = tailUtf8("café", 4);
    expect(r.tail).toBe("afé");
    expect(r.storedBytes).toBe(5);
    expect(r.trimmed).toBe(true);
    expect(r.tail).not.toContain("\ufffd");
  });

  test("aligns to a codepoint boundary when the cut falls inside a 2-byte sequence", () => {
    const r = tailUtf8("héllo", 4);
    expect(r.tail).toBe("llo");
    expect(r.storedBytes).toBe(6);
    expect(r.tail).not.toContain("\ufffd");
  });

  test("aligns to a codepoint boundary inside a 3-byte sequence", () => {
    const r = tailUtf8("€€€", 4);
    expect(r.tail).toBe("€");
    expect(r.storedBytes).toBe(9);
    expect(r.tail).not.toContain("\ufffd");
  });

  test("aligns inside a 4-byte sequence (surrogate pair codepoint)", () => {
    const r = tailUtf8("🌍🌍", 5);
    expect(r.tail).toBe("🌍");
    expect(r.storedBytes).toBe(8);
    expect(r.tail).not.toContain("\ufffd");
  });

  test("reports storedBytes as the original UTF-8 byte length, not JS char length", () => {
    const r = tailUtf8("🌍", 100);
    expect(r.storedBytes).toBe(4);
    expect(r.tail.length).toBe(2);
  });
});
