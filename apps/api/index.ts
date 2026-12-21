import { writeError, writeLog, writeWarn } from "./log";
import { checkInitialPassword, checkPasswordReset, cleanExpiredSessions } from "./auth";
import { activeBuildRuns, interruptActiveBuildRuns } from "./build-runs";
import { ensureRoutesFile } from "./caddy";
import { startCleanupScheduler, stopCleanupScheduler } from "./cleanup-scheduler";
import { interruptActiveRuns, startCronScheduler, stopCronScheduler } from "./cron";

import db from "./db";
import { startBackupScheduler, stopBackupScheduler } from "./db-backup";
import { startDockerEventConsumer, stopDockerEventConsumer } from "./docker-events";
import { maybeAutoClearForBoot } from "./drain";
import { interruptActiveExecRuns } from "./exec-async";
import { startHistoryRetention, stopHistoryRetention } from "./history-retention";
import { hostTerminalHandlers, isHostTerminal } from "./host-terminal";
import { type HostSample, startMetricsSampler, stopMetricsSampler } from "./metrics-sampler";
import { handleRequest } from "./request-handler";
import { getServerStats } from "./routes/server";
import {
  reconcileProjectStatusAfterInterrupt,
  startStatusReconciler,
  stopStatusReconciler,
} from "./status-reconciler";
import { terminalWebSocket } from "./terminal";
import { clearAllSessions, startSessionCleanup } from "./terminal-sessions";
import { sweepAllArtifacts } from "./update-artifacts";
import { sweepStaleInProgress } from "./update-audit";
import {
  defaultMarkerDir,
  ingestAllMarkers,
  startMarkerPoller,
  stopMarkerPoller,
} from "./update-marker";

checkInitialPassword();
checkPasswordReset();
void ensureRoutesFile();

maybeAutoClearForBoot();

{
  const dir = defaultMarkerDir();
  if (dir !== "") {
    const ingestResults = ingestAllMarkers(dir);
    if (ingestResults.length > 0) {
      writeLog(
        `[update-marker] boot ingest: ${ingestResults.length} marker(s); kinds: ${ingestResults
          .map((r) => r.kind)
          .join(",")}`,
      );
    }
  }
}

{
  const sweptIds = sweepStaleInProgress();
  if (sweptIds.length > 0) {
    writeWarn(
      `[update-audit] swept ${sweptIds.length} stale 'in_progress' row(s) to 'crashed': ${sweptIds.join(", ")}`,
    );
  }
}

{
  const dir = defaultMarkerDir();
  if (dir !== "") {
    const r = sweepAllArtifacts(dir);
    if (r.deleted.length > 0) {
      writeLog(`[update-artifacts] boot sweep deleted ${r.deleted.length} stale artifact(s)`);
    }
    if (r.skipped_unknown_audit.length > 0) {
      writeWarn(
        `[update-artifacts] ${r.skipped_unknown_audit.length} artifact(s) reference unknown audit_id(s): ${r.skipped_unknown_audit.join(",")} (manual cleanup only; see #98)`,
      );
    }
  }
}

const PORT = Number(process.env.PORT || 3000);

const server = Bun.serve({
  port: PORT,
  hostname: "0.0.0.0",
  idleTimeout: 255,

  fetch: handleRequest,

  websocket: {
    open(ws: import("bun").ServerWebSocket<unknown>) {
      writeLog(`[ws] open handler, isHost: ${isHostTerminal(ws.data)}`);
      if (isHostTerminal(ws.data)) {
        hostTerminalHandlers.open(ws);
      } else {
        void terminalWebSocket.open(ws);
      }
    },
    message(ws: import("bun").ServerWebSocket<unknown>, message: string | Buffer) {
      if (isHostTerminal(ws.data)) {
        hostTerminalHandlers.message(ws, message);
      } else {
        terminalWebSocket.message(ws, message);
      }
    },
    close(ws: import("bun").ServerWebSocket<unknown>, code: number, reason: string) {
      if (isHostTerminal(ws.data)) {
        hostTerminalHandlers.close(ws);
      } else {
        terminalWebSocket.close(ws, code, reason);
      }
    },
  },
});

startCronScheduler();
startSessionCleanup();
setInterval(cleanExpiredSessions, 3600_000);
startCleanupScheduler();
startStatusReconciler();
startBackupScheduler();

startMetricsSampler(async (): Promise<HostSample | null> => {
  try {
    const s = await getServerStats();
    return {
      cpu_percent: s.cpu.percent,
      cpu_cores: s.cpu.cores,
      mem_percent: s.memory.percent,
      disk_percent: s.disk.percent,
      containers_running: s.containers.running,
      containers_total: s.containers.total,
    };
  } catch {
    return null;
  }
});

startDockerEventConsumer();

startHistoryRetention();

startMarkerPoller();

const SHUTDOWN_HARD_TIMEOUT_MS = 5_000;
let shuttingDown = false;
const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  writeLog("[moor] Shutting down...");

  const hardExit = setTimeout(() => {
    writeError("[moor] shutdown hard-timeout hit; forcing exit");
    process.exit(1);
  }, SHUTDOWN_HARD_TIMEOUT_MS);
  hardExit.unref?.();

  try {
    stopCleanupScheduler();
    stopBackupScheduler();
    stopMarkerPoller();
    stopStatusReconciler();
    stopMetricsSampler();
    stopDockerEventConsumer();
    stopHistoryRetention();
    stopCronScheduler();
    void server.stop();

    const interruptedTargets: Array<{ projectId: number; containerId: string | null }> = [];
    for (const run of activeBuildRuns.values()) {
      const project = db
        .query<{ container_id: string | null }, import("bun:sqlite").SQLQueryBindings[]>(
          "SELECT container_id FROM projects WHERE id = ?",
        )
        .get(run.projectId);
      interruptedTargets.push({
        projectId: run.projectId,
        containerId: project?.container_id ?? null,
      });
    }

    const interruptedProjectIds = interruptActiveBuildRuns(
      "[moor shutting down; build/pull aborted]",
    );
    interruptActiveRuns();

    const interruptedExecIds = await interruptActiveExecRuns("[moor shutting down; exec killed]");
    clearAllSessions();
    if (interruptedProjectIds.length > 0) {
      writeLog(`[moor] interrupted ${interruptedProjectIds.length} in-flight build/pull`);
    }
    if (interruptedExecIds.length > 0) {
      writeLog(`[moor] interrupted ${interruptedExecIds.length} in-flight async exec`);
    }

    const reconciledIds = new Set(interruptedProjectIds);
    await Promise.allSettled(
      interruptedTargets
        .filter((t) => reconciledIds.has(t.projectId))
        .map((t) => reconcileProjectStatusAfterInterrupt(t.projectId, t.containerId)),
    );

    await new Promise((r) => setTimeout(r, 250));
  } finally {
    clearTimeout(hardExit);
    process.exit(0);
  }
};
process.on("SIGTERM", () => {
  void shutdown();
});
process.on("SIGINT", () => {
  void shutdown();
});

writeLog(`Moor running at http://localhost:${server.port}`);
