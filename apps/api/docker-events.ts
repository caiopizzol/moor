import { writeLog, writeWarn } from "./log";
import { LABEL_PROJECT_ID, SOCKET as SOCKET_PATH } from "./docker";
import { resolveProjectId } from "./project-correlation";
import { appendProjectEvent } from "./project-events";

const RECORDED_ACTIONS = new Set([
  "create",
  "start",
  "restart",
  "kill",
  "die",
  "oom",
  "stop",
  "destroy",
]);

export type NormalizedDockerEvent = {
  action: string;
  containerId: string;

  attributes: Record<string, string>;
  timeNano: number;
  raw: unknown;
};

export function normalizeDockerEvent(raw: unknown): NormalizedDockerEvent | null {
  if (!isRecord(raw)) return null;
  const ev = raw;
  const actor = isRecord(ev.Actor) ? ev.Actor : undefined;
  if (ev.Type !== "container") return null;
  const action = typeof ev.Action === "string" ? (ev.Action.split(":")[0] ?? "").trim() : "";
  if (!RECORDED_ACTIONS.has(action)) return null;
  const containerId = actor?.ID;
  if (typeof containerId !== "string" || containerId === "") return null;
  const attributes =
    isRecord(actor?.Attributes) &&
    Object.values(actor.Attributes).every((value) => typeof value === "string")
      ? Object.fromEntries(
          Object.entries(actor.Attributes).map(([key, value]) => [key, String(value)]),
        )
      : {};
  const timeNano = Number(ev.timeNano ?? 0);
  return {
    action,
    containerId,
    attributes,
    timeNano: Number.isFinite(timeNano) ? timeNano : 0,
    raw,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function ingestDockerEvent(raw: unknown): boolean {
  const ev = normalizeDockerEvent(raw);
  if (!ev) return false;
  const projectId = resolveProjectId(ev.containerId, ev.attributes);

  if (projectId === null) return false;
  return appendProjectEvent({
    projectId,
    containerId: ev.containerId,
    source: "docker_event",
    action: ev.action,
    occurredAtMs: ev.timeNano > 0 ? Math.floor(ev.timeNano / 1e6) : Date.now(),
    timeNano: ev.timeNano > 0 ? ev.timeNano : null,
    raw: ev.raw,
  });
}

export function shouldRecordGap(
  lastSeenMs: number | null,
  reconnectMs: number,
  thresholdMs: number,
): boolean {
  if (lastSeenMs === null) return false;
  return reconnectMs - lastSeenMs > thresholdMs;
}

const FILTERS = JSON.stringify({ type: ["container"], label: [LABEL_PROJECT_ID] });
const OVERLAP_SEC = 5;
const GAP_THRESHOLD_MS = 30_000;
const RECONNECT_BACKOFF_MS = 3_000;

let abort: AbortController | null = null;
let stopped = false;
let lastEventSec: number | null = null;
let lastSeenMs: number | null = null;

export function startDockerEventConsumer(): void {
  stopped = false;
  lastEventSec = null;
  lastSeenMs = null;
  writeLog("[docker-events] enabled: streaming container lifecycle events");
  void consumeLoop();
}

export function stopDockerEventConsumer(): void {
  stopped = true;
  abort?.abort();
}

async function consumeLoop(): Promise<void> {
  while (!stopped) {
    const nowMs = Date.now();
    if (shouldRecordGap(lastSeenMs, nowMs, GAP_THRESHOLD_MS)) {
      appendProjectEvent({
        projectId: null,
        containerId: null,
        source: "docker_event",
        action: "docker_event_gap",
        occurredAtMs: nowMs,
        raw: { from_ms: lastSeenMs, to_ms: nowMs },
      });
    }
    abort = new AbortController();
    try {
      const sinceParam = lastEventSec !== null ? `&since=${lastEventSec - OVERLAP_SEC}` : "";
      const res = await fetch(
        `http://localhost/v1.44/events?filters=${encodeURIComponent(FILTERS)}${sinceParam}`,
        { unix: SOCKET_PATH, signal: abort.signal },
      );
      if (!res.ok || !res.body) {
        writeWarn(`[docker-events] connect failed (${res.status}); retrying`);
      } else {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = "";
        while (!stopped) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let nl = buf.indexOf("\n");
          while (nl >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (line) {
              let parsed: unknown;
              try {
                parsed = JSON.parse(line);
              } catch {
                parsed = null;
              }
              if (parsed) {
                ingestDockerEvent(parsed);
                const t = Number(isRecord(parsed) ? parsed.time : undefined);
                if (Number.isFinite(t) && t > 0) lastEventSec = t;
                lastSeenMs = Date.now();
              }
            }
            nl = buf.indexOf("\n");
          }
        }
      }
    } catch {}
    if (stopped) break;
    await new Promise((r) => setTimeout(r, RECONNECT_BACKOFF_MS));
  }
}
