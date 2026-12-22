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

export async function waitForStartup(
  projectId: number,
  containerId: string,
  inspect: Inspector = realInspect,
  clock: Clock = systemClock,
): Promise<StartupResult> {
  const startedWatchingAt = clock.now();
  let lastCrash: ContainerState | null = null;

  while (true) {
    const result = await inspect(containerId);
    if (!result.ok) {
      return result.kind === "missing" ? crashed("container was removed") : { ok: true };
    }

    const { state } = result;
    const now = clock.now();
    const { live_status, live_exit_code } = parseContainerState(state, now);
    setProjectLiveState(projectId, containerId, live_status, live_exit_code);

    if (live_status === "error") return crashed(exitDetail(state));
    if (live_status === "stopped") return { ok: true };

    if (state.Restarting) lastCrash = state;
    const watchedMs = now - startedWatchingAt;
    if (live_status === "running" && watchedMs >= STABLE_AFTER_MS) return { ok: true };
    if (watchedMs >= GIVE_UP_AFTER_MS) {
      return crashed(
        lastCrash ? `keeps restarting (last ${exitDetail(lastCrash)})` : "keeps restarting",
      );
    }
    await clock.sleep(POLL_INTERVAL_MS);
  }
}
