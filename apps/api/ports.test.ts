process.env.MOOR_DB_PATH = ":memory:";

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

const { default: db, requireRow } = await import("./db");
const { autoDetectPorts, findAvailableHostPort } = await import("./ports");

function insertProject(name: string): number {
  return requireRow(
    db
      .query<{ id: number }, import("bun:sqlite").SQLQueryBindings[]>(
        "INSERT INTO projects (name) VALUES (?) RETURNING id",
      )
      .get(name),
  ).id;
}

function imageExposes(ports: string[], containers: unknown[] = []): () => void {
  const handler = async (input: string | URL | Request): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.pathname === "/v1.44/containers/json") return Response.json(containers);
    return Response.json({
      Config: { ExposedPorts: Object.fromEntries(ports.map((p) => [p, {}])) },
    });
  };
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(handler, { preconnect: () => {} }),
  );
  return () => fetchSpy.mockRestore();
}

async function rejectionOf(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof Error) return error;
    throw new Error(`expected an Error rejection, got ${String(error)}`, { cause: error });
  }
  throw new Error("expected promise to reject");
}

describe("autoDetectPorts error handling", () => {
  let restoreFetch: () => void = () => {};

  beforeEach(() => {
    db.query("DELETE FROM port_mappings").run();
    db.query("DELETE FROM projects").run();
  });
  afterEach(() => restoreFetch());

  test("skips a container port with no free host port and maps the rest", async () => {
    const occupant = insertProject("occupant");
    const insert = db.query(
      "INSERT INTO port_mappings (project_id, host_port, container_port, protocol) VALUES (?, ?, ?, 'tcp')",
    );
    for (let port = 8080; port < 8180; port++) insert.run(occupant, port, port);
    const project = insertProject("app");
    restoreFetch = imageExposes(["8080/tcp", "9090/tcp"]);

    const ports = await autoDetectPorts(project, "app:latest", true);

    expect(ports.map(({ host_port, container_port }) => ({ host_port, container_port }))).toEqual([
      { host_port: 9090, container_port: 9090 },
    ]);
  });

  test("reserves Docker publications while keeping the replaced container's bindings", async () => {
    const id = insertProject("app");
    db.query("UPDATE projects SET container_id = 'own' WHERE id = ?").run(id);
    db.query(
      "INSERT INTO port_mappings (project_id, host_port, container_port) VALUES (?, 8081, 8080)",
    ).run(id);
    restoreFetch = imageExposes(
      ["8081/tcp", "8080/tcp", "9090/tcp"],
      [
        { Id: "own", Ports: [{ Type: "tcp", PublicPort: 8081 }] },
        {
          Id: "other",
          Ports: [
            { Type: "tcp", PublicPort: 8082 },
            { Type: "udp", PublicPort: 9090 },
          ],
        },
      ],
    );
    const ports = await autoDetectPorts(id, "app:latest", true);
    expect(ports.map((p) => [p.container_port, p.host_port])).toEqual([
      [8080, 8081],
      [8081, 8083],
      [9090, 9090],
    ]);
  });

  test("moves an existing mapping held by another Docker container", async () => {
    const id = insertProject("other");
    db.query(
      "INSERT INTO port_mappings (project_id, host_port, container_port) VALUES (?, 8080, 8080)",
    ).run(id);
    restoreFetch = imageExposes(
      ["8080/tcp"],
      [{ Id: "elsewhere", Ports: [{ Type: "tcp", PublicPort: 8080 }] }],
    );
    expect(await autoDetectPorts(id, "app:latest", true)).toMatchObject([{ host_port: 8081 }]);
  });

  test("rethrows a database write failure instead of skipping the port", async () => {
    restoreFetch = imageExposes(["8080/tcp"]);

    const error = await rejectionOf(autoDetectPorts(999_999, "app:latest", true));

    expect(error.message).toContain("FOREIGN KEY constraint failed");
  });
});

test("skips a host port published by another Docker container", () => {
  expect(findAvailableHostPort(39000, new Set([39000]))).toBe(39001);
});
