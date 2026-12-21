import { expect, test } from "bun:test";

test("heartbeat accepts positive intervals and falls back to 30 seconds for invalid inputs", () => {
  for (const interval of ["0", "000", "-1", "oops", "", "7"]) {
    const result = Bun.spawnSync({
      cmd: ["sh", "-c", 'sleep() { exit "$1"; }; . ./app.sh'],
      cwd: import.meta.dir,
      env: { INTERVAL_SECONDS: interval },
      timeout: 2000,
    });
    expect(result.exitCode).toBe(interval === "7" ? 7 : 30);
  }
});
