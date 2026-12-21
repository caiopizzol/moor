import { writeLog } from "./log";
import type { ServerWebSocket } from "bun";
import { type Subprocess, spawn } from "bun";
import { isJsonObject } from "./http";
import type { UpgradeServer } from "./terminal";

type WsData = {
  type: "host";
};

type PtyState = {
  proc: Subprocess;
  cols: number;
  rows: number;
};

const ptyStates = new WeakMap<ServerWebSocket<unknown>, PtyState>();

export function upgradeHostTerminal(req: Request, server: UpgradeServer): Response | true {
  const upgraded = server.upgrade(req, {
    data: { type: "host" },
  });
  if (upgraded) return true;
  return new Response("WebSocket upgrade failed", { status: 500 });
}

export function isHostTerminal(data: unknown): data is WsData {
  return isJsonObject(data) && data.type === "host";
}

export const hostTerminalHandlers = {
  open(ws: ServerWebSocket<unknown>) {
    if (!isHostTerminal(ws.data)) return;
    writeLog("[host-terminal] WebSocket opened");

    const shell = process.env.SHELL || "/bin/bash";

    const safeEnv = { ...process.env };
    delete safeEnv.MOOR_RESET_PASSWORD;

    const proc = spawn(["script", "-q", "/dev/null", "-c", shell], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...safeEnv,
        TERM: "xterm-256color",
        COLUMNS: "80",
        LINES: "24",
      },
    });

    const state: PtyState = { proc, cols: 80, rows: 24 };
    ptyStates.set(ws, state);

    if (proc.stdout) {
      const reader = proc.stdout.getReader();
      const decoder = new TextDecoder();
      void (async () => {
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            try {
              ws.send(decoder.decode(value));
            } catch {
              break;
            }
          }
        } catch {}
        try {
          ws.close(1000, "Shell exited");
        } catch {}
      })();
    }

    if (proc.stderr) {
      const reader = proc.stderr.getReader();
      const decoder = new TextDecoder();
      void (async () => {
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            try {
              ws.send(decoder.decode(value));
            } catch {
              break;
            }
          }
        } catch {}
      })();
    }

    void proc.exited.then((code) => {
      writeLog(`[host-terminal] process exited with code ${code}`);
      try {
        ws.close(1000, "Shell exited");
      } catch {}
    });
  },

  message(ws: ServerWebSocket<unknown>, message: string | Buffer) {
    const state = ptyStates.get(ws);
    const stdin = state?.proc.stdin;
    if (!stdin || typeof stdin === "number") return;

    if (typeof message === "string" && message.startsWith('{"type":"resize"')) {
      try {
        const parsed: unknown = JSON.parse(message);
        if (
          !isJsonObject(parsed) ||
          typeof parsed.cols !== "number" ||
          typeof parsed.rows !== "number"
        )
          return;
        state.cols = parsed.cols;
        state.rows = parsed.rows;
        void stdin.write(new TextEncoder().encode(`\x1b[8;${parsed.rows};${parsed.cols}t`));
      } catch {}
      return;
    }

    const data = typeof message === "string" ? new TextEncoder().encode(message) : message;
    void stdin.write(data);
  },

  close(ws: ServerWebSocket<unknown>) {
    writeLog("[host-terminal] WebSocket closed");
    const state = ptyStates.get(ws);
    if (state?.proc) {
      state.proc.kill();
      ptyStates.delete(ws);
    }
  },
};
