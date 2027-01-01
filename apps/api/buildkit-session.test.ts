import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { connect as connectHttp2, type ClientHttp2Session } from "node:http2";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openBuildKitSession } from "./buildkit-session";

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

async function fakeDocker(onRequest: (head: string, socket: Socket) => void): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "moor-session-"));
  const path = join(dir, "docker.sock");
  const server: Server = createServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", (data) => onRequest(data.toString(), socket));
  });
  await new Promise<void>((resolve) => server.listen(path, resolve));
  cleanups.push(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return path;
}

function callGrpc(client: ClientHttp2Session, path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const request = client.request({
      ":method": "POST",
      ":path": path,
      "content-type": "application/grpc",
      te: "trailers",
    });
    let status = "";
    request.on("response", (headers) => (status ||= String(headers["grpc-status"] ?? "")));
    request.on("trailers", (headers) => (status ||= String(headers["grpc-status"] ?? "")));
    request.on("error", reject);
    request.on("end", () => resolve(status));
    request.resume();
    request.end(Buffer.alloc(5));
  });
}

test("answers health checks and tells BuildKit it has no credentials", async () => {
  const upgraded = Promise.withResolvers<{ head: string; socket: Socket }>();
  const path = await fakeDocker((head, socket) => {
    socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: h2c\r\n\r\n");
    upgraded.resolve({ head, socket });
  });

  const session = await openBuildKitSession(path);
  cleanups.push(session.close);
  const { head, socket } = await upgraded.promise;
  expect(head).toStartWith("POST /v1.44/session HTTP/1.1\r\n");
  expect(head).toContain(`X-Docker-Expose-Session-Uuid: ${session.id}\r\n`);

  const client = connectHttp2("http://localhost", { createConnection: () => socket });
  client.on("error", () => {});
  cleanups.push(() => client.destroy());
  expect(await callGrpc(client, "/grpc.health.v1.Health/Check")).toBe("0");
  expect(await callGrpc(client, "/moby.filesync.v1.Auth/Credentials")).toBe("12");

  const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
  session.close();
  await closed;
});

test("keeps HTTP/2 bytes that arrive together with the upgrade response", async () => {
  const answered = Promise.withResolvers<Buffer>();
  const path = await fakeDocker((_head, socket) => {
    const ping = Buffer.from([0, 0, 8, 6, 0, 0, 0, 0, 0, 1, 2, 3, 4, 5, 6, 7, 8]);
    const pong = Buffer.from([0, 0, 8, 6, 1, 0, 0, 0, 0, 1, 2, 3, 4, 5, 6, 7, 8]);
    let received = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      received = Buffer.concat([received, chunk]);
      if (received.includes(pong)) answered.resolve(received);
    });
    socket.write(
      Buffer.concat([
        Buffer.from("HTTP/1.1 101 Switching Protocols\r\nUpgrade: h2c\r\n\r\n"),
        Buffer.from("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n"),
        Buffer.from([0, 0, 0, 4, 0, 0, 0, 0, 0]),
        ping,
      ]),
    );
  });
  const session = await openBuildKitSession(path);
  cleanups.push(session.close);
  expect((await answered.promise).includes(Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]))).toBe(true);
});

test("fails when Docker refuses the session", async () => {
  const path = await fakeDocker((_head, socket) => {
    socket.end("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n");
  });
  const error: unknown = await openBuildKitSession(path).catch((reason: unknown) => reason);
  expect(String(error)).toContain("400 Bad Request");
});

test("stops waiting for Docker when the build is cancelled", async () => {
  const abort = new AbortController();
  const path = await fakeDocker(() => abort.abort());
  const error: unknown = await openBuildKitSession(path, abort.signal).catch(
    (reason: unknown) => reason,
  );
  expect(String(error)).toContain("AbortError");
});
