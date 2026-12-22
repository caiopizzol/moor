import { expect, test } from "bun:test";
import { runKind } from "./run-display";

test("a run is named after its cron job, or is a deployment", () => {
  expect(runKind({ cron_id: 3, cron_name: "nightly" })).toBe("cron(nightly)");
  expect(runKind({ cron_id: 3, cron_name: null })).toBe("cron");
  expect(runKind({ kind: "cron", cron_id: null, cron_name: null })).toBe("cron");
  expect(runKind({ kind: "deploy", cron_id: null, cron_name: null })).toBe("deploy");
  expect(runKind({ cron_id: null, cron_name: null })).toBe("deploy");
});
