import { describe, expect, test } from "bun:test";
import { formatLogValue } from "./log";

describe("formatLogValue", () => {
  test("formats primitives with String", () => {
    expect(
      [undefined, null, 42, true, 10n, Symbol("tag"), "text"].map((value) => formatLogValue(value)),
    ).toEqual(["undefined", "null", "42", "true", "10", "Symbol(tag)", "text"]);
  });

  test("formats errors with their stack or message", () => {
    const error = new Error("boom");
    expect(formatLogValue(error)).toBe(error.stack ?? "boom");
    error.stack = undefined;
    expect(formatLogValue(error)).toBe("boom");
  });

  test("serializes objects as JSON and falls back when JSON has no output", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    expect(formatLogValue({ a: 1 })).toBe('{"a":1}');
    expect(formatLogValue(circular)).toBe("[object Object]");
    expect(formatLogValue({ toJSON: () => undefined })).toBe("[object Object]");
    expect(formatLogValue(function named() {})).toBe("[Function named]");
  });
});
