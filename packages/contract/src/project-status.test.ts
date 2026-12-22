import { expect, test } from "bun:test";
import { currentProjectStatus, isProjectUp } from "./project-status";

test("a project Moor started shows what Docker sees", () => {
  expect(currentProjectStatus({ status: "running", live_status: "restarting" })).toBe("restarting");
  expect(currentProjectStatus({ status: "running", live_status: "error" })).toBe("error");
});

test("Moor's own state wins during a build, after a failure, and before the first check", () => {
  expect(currentProjectStatus({ status: "building", live_status: "running" })).toBe("building");
  expect(currentProjectStatus({ status: "error", live_status: "running" })).toBe("error");
  expect(currentProjectStatus({ status: "running", live_status: null })).toBe("running");
});

test("a crash-looping project can still be stopped, but a dead container is not up", () => {
  expect(["running", "restarting"].every(isProjectUp)).toBe(true);
  expect(["stopped", "error", "missing", "building"].some(isProjectUp)).toBe(false);
});
