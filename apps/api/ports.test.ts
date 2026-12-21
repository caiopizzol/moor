process.env.MOOR_DB_PATH = ":memory:";

import { expect, test } from "bun:test";
import { findAvailableHostPort } from "./ports";

test("skips a host port occupied by another local listener", () => {
  const occupiedPort = 39000;
  const listener = Bun.listen({
    hostname: "127.0.0.1",
    port: occupiedPort,
    socket: { data() {} },
  });

  try {
    expect(findAvailableHostPort(occupiedPort)).toBe(occupiedPort + 1);
  } finally {
    listener.stop(true);
  }
});
