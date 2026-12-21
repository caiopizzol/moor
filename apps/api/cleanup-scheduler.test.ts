process.env.MOOR_DB_PATH = ":memory:";

import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";

const cleanup = await import("./cleanup");
const { _setCycleRunningForTest, parseIntervalHours, runScheduledCleanup } =
  await import("./cleanup-scheduler");

describe("#59 parseIntervalHours — env-driven, off by default", () => {
  test("returns null when the env var is unset or empty", () => {
    expect(parseIntervalHours(undefined)).toBeNull();
    expect(parseIntervalHours("")).toBeNull();
  });

  test("returns null for non-numeric, NaN, or zero/negative values", () => {
    expect(parseIntervalHours("nope")).toBeNull();
    expect(parseIntervalHours("0")).toBeNull();
    expect(parseIntervalHours("-1")).toBeNull();
    expect(parseIntervalHours("Infinity")).toBeNull();
  });

  test("accepts positive numbers within the valid range", () => {
    expect(parseIntervalHours("24")).toBe(24);
    expect(parseIntervalHours("0.5")).toBe(0.5);
    expect(parseIntervalHours("168")).toBe(168);
  });

  test("rejects intervals above setInterval ms cap — would silently become a tight loop", () => {
    expect(parseIntervalHours("720")).toBeNull();
    expect(parseIntervalHours("1000")).toBeNull();
  });

  test("rejects intervals below 1 minute — never useful, only misconfiguration", () => {
    expect(parseIntervalHours("0.0001")).toBeNull();
    expect(parseIntervalHours("0.01")).toBeNull();
  });

  test("just-above-floor and just-below-ceiling values are accepted", () => {
    expect(parseIntervalHours(`${1 / 60}`)).toBe(1 / 60);

    expect(parseIntervalHours("596")).toBe(596);
  });
});

describe("#59 runScheduledCleanup overlap guard", () => {
  afterEach(() => {
    mock.restore();
    _setCycleRunningForTest(false);
  });

  test("skips when a previous cycle is still running — never overlaps", async () => {
    const plan = spyOn(cleanup, "planCleanup").mockResolvedValue({
      candidates: [],
      total_reclaimable_bytes: 0,
    });
    _setCycleRunningForTest(true);

    await runScheduledCleanup();

    expect(plan).not.toHaveBeenCalled();
  });

  test("runs a cleanup plan when no previous cycle is running", async () => {
    const plan = spyOn(cleanup, "planCleanup").mockResolvedValue({
      candidates: [],
      total_reclaimable_bytes: 0,
    });
    _setCycleRunningForTest(false);

    await runScheduledCleanup();

    expect(plan).toHaveBeenCalledTimes(1);
    expect(plan).toHaveBeenCalledWith(["dangling_image"]);
  });
});
