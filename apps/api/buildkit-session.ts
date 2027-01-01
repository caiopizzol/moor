import { createServer, type ServerHttp2Stream } from "node:http2";
import { connect, type Socket } from "node:net";

export type BuildKitSession = { id: string; close: () => void };

const HANDSHAKE_TIMEOUT = 30_000;
const GRPC_UNIMPLEMENTED = "12";
const SERVING_RESPONSE = Buffer.from([0, 0, 0, 0, 2, 8, 1]);

function serveAnonymousSession(socket: Socket): void {
  const server = createServer();
  server.on("sessionError", () => socket.destroy());
  server.on("stream", (stream: ServerHttp2Stream, headers) => {
    stream.on("error", () => {});
    stream.resume();
    const reply = { ":status": 200, "content-type": "application/grpc" };
    if (headers[":path"] !== "/grpc.health.v1.Health/Check") {
      stream.respond({ ...reply, "grpc-status": GRPC_UNIMPLEMENTED }, { endStream: true });
      return;
    }
    stream.on("wantTrailers", () => stream.sendTrailers({ "grpc-status": "0" }));
    stream.respond(reply, { waitForTrailers: true });
    stream.end(SERVING_RESPONSE);
  });
  server.emit("connection", socket);
  socket.resume();
}

export async function openBuildKitSession(
  socketPath: string,
  signal?: AbortSignal,
): Promise<BuildKitSession> {
  const timeout = AbortSignal.timeout(HANDSHAKE_TIMEOUT);
  const handshake = signal ? AbortSignal.any([signal, timeout]) : timeout;
  handshake.throwIfAborted();

  const id = crypto.randomUUID();
  const socket = connect(socketPath);
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  let received = Buffer.alloc(0);

  const onAbort = (): void => reject(handshake.reason);
  const onClose = (): void => reject(new Error("Docker closed the BuildKit session"));
  const onData = (chunk: Buffer): void => {
    received = Buffer.concat([received, chunk]);
    const end = received.indexOf("\r\n\r\n");
    if (end === -1) return;
    const status = received.subarray(0, received.indexOf("\r\n")).toString();
    if (!status.startsWith("HTTP/1.1 101 ")) {
      reject(new Error(`Docker refused the BuildKit session: ${status}`));
      return;
    }
    socket.pause();
    socket.off("data", onData);
    const rest = received.subarray(end + 4);
    if (rest.length > 0) socket.unshift(rest);
    resolve();
  };

  handshake.addEventListener("abort", onAbort, { once: true });
  socket.on("error", reject);
  socket.on("close", onClose);
  socket.on("data", onData);
  socket.write(
    [
      "POST /v1.44/session HTTP/1.1",
      "Host: localhost",
      "Connection: Upgrade",
      "Upgrade: h2c",
      `X-Docker-Expose-Session-Uuid: ${id}`,
      "X-Docker-Expose-Session-Name: moor",
      "\r\n",
    ].join("\r\n"),
  );

  try {
    await promise;
  } catch (error) {
    socket.destroy();
    throw error;
  } finally {
    handshake.removeEventListener("abort", onAbort);
  }
  serveAnonymousSession(socket);
  return { id, close: () => socket.destroy() };
}
