process.env.MOOR_DB_PATH = ":memory:";

import { beforeEach, expect, test } from "bun:test";

const { default: db, requireRow } = await import("./db");
const { resolveProjectId } = await import("./project-correlation");
const { LABEL_PROJECT_ID } = await import("./docker");

function makeProject(name: string, containerId: string | null = null): number {
  const row = requireRow(
    db
      .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
        "INSERT INTO projects (name, container_id) VALUES (?, ?) RETURNING id",
      )
      .get(name, containerId),
  );
  return row.id;
}

beforeEach(() => {
  db.query("DELETE FROM projects").run();
});

test("resolves to the labeled project when it exists", () => {
  const id = makeProject("p1", "cid-1");
  expect(resolveProjectId({ [LABEL_PROJECT_ID]: String(id) })).toBe(id);
});

test("trusts the label even when another project holds the container id", () => {
  const a = makeProject("a", "cid-a");
  makeProject("b", "cid-b");
  expect(resolveProjectId({ [LABEL_PROJECT_ID]: String(a) })).toBe(a);
});

test("returns null for a missing, malformed or stale label", () => {
  makeProject("p1", "cid-1");
  expect(resolveProjectId({})).toBeNull();
  expect(resolveProjectId({ [LABEL_PROJECT_ID]: "not-a-number" })).toBeNull();
  expect(resolveProjectId({ [LABEL_PROJECT_ID]: "9999" })).toBeNull();
});
