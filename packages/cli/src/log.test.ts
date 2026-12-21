import { expect, test } from "bun:test";
import { formatLogValue } from "./log";

test("formatLogValue prints primitives as written", () => {
  expect(
    [
      "text",
      42,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      -0,
      true,
      10n,
      undefined,
      null,
      Symbol("tag"),
    ].map(formatLogValue),
  ).toEqual([
    "text",
    "42",
    "NaN",
    "Infinity",
    "0",
    "true",
    "10",
    "undefined",
    "null",
    "Symbol(tag)",
  ]);
});

test("formatLogValue serializes objects and falls back when JSON cannot represent them", () => {
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  expect(formatLogValue({ a: 1, b: [2] })).toBe('{"a":1,"b":[2]}');
  expect(formatLogValue(circular)).toBe("[object Object]");
  expect(formatLogValue({ toJSON: () => undefined })).toBe("[object Object]");
  expect(formatLogValue([1, "two"])).toBe('[1,"two"]');
  expect(formatLogValue(function named() {})).toBe("[Function named]");
});

test("formatLogValue prefers an Error stack and falls back to its message", () => {
  const withStack = new Error("boom");
  expect(formatLogValue(withStack)).toBe(withStack.stack ?? "missing stack");
  const withoutStack = new Error("plain");
  withoutStack.stack = undefined;
  expect(formatLogValue(withoutStack)).toBe("plain");
});
