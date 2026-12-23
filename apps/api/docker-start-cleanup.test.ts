process.env.MOOR_DB_PATH = ":memory:";

import { describe, expect, test } from "bun:test";

const { startOrCleanup } = await import("./docker");

async function rejectionOf(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof Error) return error;
    throw new Error(`expected an Error rejection, got ${String(error)}`, { cause: error });
  }
  throw new Error("expected promise to reject");
}

describe("#134 startOrCleanup — orphan cleanup on failed start", () => {
  test("start succeeds → container kept, remove never called", async () => {
    const removed: string[] = [];
    await startOrCleanup(
      "abc123",
      async () => {},
      async (id) => {
        removed.push(id);
      },
    );
    expect(removed).toEqual([]);
  });

  test("start fails → removes the created id, original error rethrown", async () => {
    const removed: string[] = [];
    const error = await rejectionOf(
      startOrCleanup(
        "abc123",
        async () => {
          throw new Error("Container start failed: boom");
        },
        async (id) => {
          removed.push(id);
        },
      ),
    );
    expect(error.message).toContain("Container start failed: boom");
    expect(removed).toEqual(["abc123"]);
  });

  test("file injection fails (pre-start) → also removes the created id", async () => {
    const removed: string[] = [];
    const error = await rejectionOf(
      startOrCleanup(
        "def456",
        async () => {
          throw new Error("Container file injection failed (500): boom");
        },
        async (id) => {
          removed.push(id);
        },
      ),
    );
    expect(error.message).toContain("Container file injection failed");
    expect(removed).toEqual(["def456"]);
  });

  test("cleanup remove fails → original start error still wins (not masked)", async () => {
    const error = await rejectionOf(
      startOrCleanup(
        "ghi789",
        async () => {
          throw new Error("Container start failed: boom");
        },
        async () => {
          throw new Error("remove exploded");
        },
      ),
    );
    expect(error.message).toContain("Container start failed: boom");
  });
});
