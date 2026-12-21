process.env.MOOR_DB_PATH = ":memory:";

import { describe, expect, test } from "bun:test";

const { startOrCleanup } = await import("./docker");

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
    expect(
      startOrCleanup(
        "abc123",
        async () => {
          throw new Error("Container start failed: boom");
        },
        async (id) => {
          removed.push(id);
        },
      ),
    ).rejects.toThrow("Container start failed: boom");
    expect(removed).toEqual(["abc123"]);
  });

  test("network connect fails (pre-start) → also removes the created id", async () => {
    const removed: string[] = [];
    expect(
      startOrCleanup(
        "def456",
        async () => {
          throw new Error("Network connect failed (500): boom");
        },
        async (id) => {
          removed.push(id);
        },
      ),
    ).rejects.toThrow("Network connect failed");
    expect(removed).toEqual(["def456"]);
  });

  test("cleanup remove fails → original start error still wins (not masked)", async () => {
    expect(
      startOrCleanup(
        "ghi789",
        async () => {
          throw new Error("Container start failed: boom");
        },
        async () => {
          throw new Error("remove exploded");
        },
      ),
    ).rejects.toThrow("Container start failed: boom");
  });
});
