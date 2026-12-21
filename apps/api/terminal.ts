import { writeError, writeLog } from "./log";
import type { ServerWebSocket } from "bun";
import db from "./db";
import { inspectExec, SOCKET as SOCKET_PATH } from "./docker";
import { requireNotDraining } from "./drain";
import { isJsonObject, readJsonValue } from "./http";
import { liveRequireErrorResponse, requireLiveContainer } from "./status-reconciler";
import {
  getLastCommand,
  hasRecentOutput,
  markDetached,
  setDockerSocket,
  setLastCommand,
  touchOutput,
  trackSession,
  untrackSession,
} from "./terminal-sessions";

type WsData = {
  projectId: number;
  containerId: string;
};

export type UpgradeServer = {
  upgrade: (request: Request, options: { data: unknown }) => boolean;
};

type WsState = {
  _dockerSocket: { write: (data: string | Buffer) => void; end: () => void } | null;
  _execId: string;
  _cmdBuffer: string;
};

const wsStates = new WeakMap<ServerWebSocket<unknown>, WsState>();

function isTerminalData(data: unknown): data is WsData {
  return (
    isJsonObject(data) && typeof data.projectId === "number" && typeof data.containerId === "string"
  );
}

export async function upgradeTerminal(
  req: Request,
  server: UpgradeServer,
): Promise<Response | true> {
  const drained = requireNotDraining();
  if (drained) return drained;

  const url = new URL(req.url);
  const match = url.pathname.match(/^\/api\/projects\/(\d+)\/terminal$/);
  if (!match) return new Response("Not found", { status: 404 });

  const projectId = Number(match[1]);
  const project = db
    .query<
      {
        id: number;
        container_id: string | null;
        status: string;
      },
      import("bun:sqlite").SQLQueryBindings[]
    >("SELECT id, container_id, status FROM projects WHERE id = ?")
    .get(projectId);
  if (!project) return new Response("Project not found", { status: 404 });

  const live = await requireLiveContainer(project);
  const errorRes = liveRequireErrorResponse(live);
  if (errorRes) return errorRes;

  const upgraded = server.upgrade(req, {
    data: { projectId, containerId: project.container_id },
  });

  if (upgraded) return true;
  return new Response("WebSocket upgrade failed", { status: 500 });
}

async function createExec(containerId: string): Promise<string> {
  const res = await fetch(`http://localhost/v1.44/containers/${containerId}/exec`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      Cmd: ["/bin/sh"],
      AttachStdin: true,
      AttachStdout: true,
      AttachStderr: true,
      Tty: true,
    }),
    unix: SOCKET_PATH,
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Exec create failed: ${res.status} ${body}`);
  }

  const value = await readJsonValue(res);
  if (!isJsonObject(value) || typeof value.Id !== "string")
    throw new Error("Exec create response missing Id");
  return value.Id;
}

function buildExecStartRequest(execId: string): string {
  const body = JSON.stringify({ Detach: false, Tty: true });
  return [
    `POST /v1.44/exec/${execId}/start HTTP/1.1`,
    "Host: localhost",
    "Content-Type: application/json",
    `Content-Length: ${body.length}`,
    "Connection: Upgrade",
    "Upgrade: tcp",
    "",
    body,
  ].join("\r\n");
}

export const terminalWebSocket = {
  async open(ws: ServerWebSocket<unknown>) {
    if (!isTerminalData(ws.data)) return;
    const { containerId, projectId } = ws.data;
    writeLog(`[terminal] WebSocket opened for container ${containerId.slice(0, 12)}`);

    let execId: string | undefined;
    try {
      execId = await createExec(containerId);
      writeLog(`[terminal] exec created: ${execId.slice(0, 12)}`);
      trackSession(execId, projectId);

      let headersParsed = false;
      let headerBuffer = "";

      const dockerSocket = await Bun.connect({
        unix: SOCKET_PATH,
        socket: {
          data(_socket, data) {
            if (!headersParsed) {
              headerBuffer += data.toString();
              const headerEnd = headerBuffer.indexOf("\r\n\r\n");
              if (headerEnd === -1) return;
              headersParsed = true;
              const remaining = headerBuffer.slice(headerEnd + 4);
              if (remaining.length > 0) ws.send(remaining);
              return;
            }
            if (execId) touchOutput(execId);
            ws.send(data);
          },
          error(_socket, err) {
            writeError("[terminal] Docker socket error:", err.message);
            ws.close(1011, "Docker connection error");
          },
          close() {
            writeLog("[terminal] Docker socket closed");
            ws.close(1000, "Docker connection closed");
          },
        },
      });

      const wsState: WsState = { _dockerSocket: dockerSocket, _execId: execId, _cmdBuffer: "" };
      wsStates.set(ws, wsState);

      setDockerSocket(execId, dockerSocket);

      dockerSocket.write(buildExecStartRequest(execId));
      writeLog(`[terminal] exec started, streaming`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Unknown error";
      writeError(`[terminal] setup failed: ${msg}`);
      if (execId) untrackSession(execId);
      ws.send(`\r\nError: ${msg}\r\n`);
      ws.close(1011, msg);
    }
  },

  message(ws: ServerWebSocket<unknown>, message: string | Buffer) {
    const wsState = wsStates.get(ws);
    if (!wsState?._dockerSocket) return;

    if (typeof message === "string" && message.startsWith('{"type":"resize"')) {
      try {
        const parsed: unknown = JSON.parse(message);
        if (
          !isJsonObject(parsed) ||
          typeof parsed.cols !== "number" ||
          typeof parsed.rows !== "number"
        )
          return;
        void fetch(
          `http://localhost/v1.44/exec/${wsState._execId}/resize?h=${parsed.rows}&w=${parsed.cols}`,
          {
            method: "POST",
            unix: SOCKET_PATH,
          },
        ).catch(() => {});
        return;
      } catch {}
    }

    const text = typeof message === "string" ? message : message.toString();
    let inEscape = false;
    for (const ch of text) {
      if (inEscape) {
        if ((ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z")) {
          inEscape = false;
        }
        continue;
      }
      if (ch === "\x1b") {
        inEscape = true;
      } else if (ch === "\r" || ch === "\n") {
        const cmd = wsState._cmdBuffer.trim();
        if (cmd) setLastCommand(wsState._execId, cmd);
        wsState._cmdBuffer = "";
      } else if (ch === "\x7f" || ch === "\x08") {
        wsState._cmdBuffer = wsState._cmdBuffer.slice(0, -1);
      } else if (ch === "\x03") {
        wsState._cmdBuffer = "";
      } else if (ch >= " ") {
        wsState._cmdBuffer += ch;
      }
    }

    wsState._dockerSocket.write(message);
  },

  close(ws: ServerWebSocket<unknown>, code: number, reason: string) {
    writeLog(`[terminal] WebSocket closed: ${code} ${reason}`);
    const execId = wsStates.get(ws)?._execId;

    if (execId) {
      setTimeout(async () => {
        const data = await inspectExec(execId);
        if (data?.Running && getLastCommand(execId) && hasRecentOutput(execId)) {
          markDetached(execId);
        } else {
          untrackSession(execId);
        }
      }, 1000);
    }
    wsStates.delete(ws);
  },
};
