import {
  type ContainerState,
  type Inspector,
  parseContainerState,
  realInspect,
  setProjectLiveState,
} from "./status-reconciler";

const STABLE_AFTER_MS = 5_000;
const GIVE_UP_AFTER_MS = 15_000;
const POLL_INTERVAL_MS = 250;

export type StartupResult = { ok: true } | { ok: false; message: string };

type Clock = { now: () => number; sleep: (ms: number) => Promise<unknown> };

const systemClock: Clock = { now: () => Date.now(), sleep: (ms) => Bun.sleep(ms) };

function crashed(detail: string): StartupResult {
  return {
    ok: false,
    message: `The container started, but the app ${detail}. Check its logs, fix the cause, then redeploy.`,
  };
}

function exitDetail(state: ContainerState): string {
  return state.OOMKilled ? "ran out of memory" : `exited with code ${state.ExitCode ?? "unknown"}`;
}

function crashLoop(lastCrash: ContainerState | null): StartupResult {
  return crashed(
    lastCrash ? `keeps restarting (last ${exitDetail(lastCrash)})` : "keeps restarting",
  );
}

export async function waitForStartup(
  projectId: number,
  containerId: string,
  inspect: Inspector = realInspect,
  clock: Clock = systemClock,
): Promise<StartupResult> {
  const startedWatchingAt = clock.now();
  let lastCrash: ContainerState | null = null;
  let currentStart: string | undefined;
  let upSince = startedWatchingAt;
  let giveUpAt = startedWatchingAt + GIVE_UP_AFTER_MS;
  let firstRestartAt: number | undefined;

  while (true) {
    const result = await inspect(containerId);
    const now = clock.now();

    if (result.ok) {
      const { state } = result;
      const { live_status, live_exit_code } = parseContainerState(state, now);
      setProjectLiveState(projectId, containerId, live_status, live_exit_code);

      if (live_status === "error") return crashed(exitDetail(state));
      if (live_status === "stopped") return { ok: true };

      if (state.Restarting) lastCrash = state;
      if (state.Restarting || state.StartedAt !== currentStart) {
        currentStart = state.StartedAt;
        upSince = now;
      }
      if (live_status === "restarting") firstRestartAt ??= now;
      if (state.Health) giveUpAt = Math.max(giveUpAt, upSince + state.Health.deadlineMs);

      if (state.Health?.Status === "unhealthy" && !state.Restarting) {
        return {
          ok: false,
          message: "Docker reported the container as unhealthy. Check its health check logs.",
        };
      }
      const passesHealthCheck = !state.Health || state.Health.Status === "healthy";
      if (passesHealthCheck && now - upSince >= STABLE_AFTER_MS) {
        setProjectLiveState(projectId, containerId, "running", null);
        return { ok: true };
      }
      if (
        live_status === "restarting" &&
        firstRestartAt !== undefined &&
        now - firstRestartAt >= GIVE_UP_AFTER_MS
      ) {
        return crashLoop(lastCrash);
      }
      if (now >= giveUpAt) {
        if (state.Health) {
          return {
            ok: false,
            message: "Startup verification timed out waiting for a healthy container.",
          };
        }
        return live_status === "running" ? { ok: true } : crashLoop(lastCrash);
      }
    } else if (result.kind === "missing") {
      setProjectLiveState(projectId, containerId, "missing", null);
      return crashed("container was removed");
    } else if (now >= giveUpAt) {
      return lastCrash
        ? crashLoop(lastCrash)
        : {
            ok: false,
            message: "Startup verification timed out. Docker inspection failed: " + result.message,
          };
    }

    await clock.sleep(POLL_INTERVAL_MS);
  }
}
