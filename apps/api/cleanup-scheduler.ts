import { writeError, writeLog, writeWarn } from "./log";
import { type ExecuteCandidate, executeCleanup, planCleanup } from "./cleanup";

let intervalHandle: ReturnType<typeof setInterval> | null = null;
let cycleRunning = false;

const MIN_INTERVAL_MS = 60_000;
const MAX_INTERVAL_MS = 2_147_483_647;
const MIN_HOURS = MIN_INTERVAL_MS / 3_600_000;
const MAX_HOURS = MAX_INTERVAL_MS / 3_600_000;

export function parseIntervalHours(raw: string | undefined): number | null {
  if (!raw) return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  const ms = n * 3_600_000;
  if (ms < MIN_INTERVAL_MS || ms > MAX_INTERVAL_MS) return null;
  return n;
}

export async function runScheduledCleanup(): Promise<void> {
  if (cycleRunning) {
    writeLog("[cleanup-scheduler] previous cycle still running; skipping this tick");
    return;
  }
  cycleRunning = true;
  try {
    const plan = await planCleanup(["dangling_image"]);
    if (plan.candidates.length === 0) {
      writeLog("[cleanup-scheduler] nothing to clean");
      return;
    }
    const candidates: ExecuteCandidate[] = plan.candidates.flatMap((c) =>
      c.category === "dangling_image" ? [{ category: "dangling_image", id: c.id }] : [],
    );
    const result = await executeCleanup(candidates);
    const failures = result.results.filter((r) => r.error !== null).length;
    writeLog(
      `[cleanup-scheduler] audit_id=${result.audit_id} candidates=${candidates.length} reclaimed=${result.total_reclaimed_bytes}B errors=${failures}`,
    );
  } catch (e) {
    writeError("[cleanup-scheduler] cycle failed:", e instanceof Error ? e.message : e);
  } finally {
    cycleRunning = false;
  }
}

export function startCleanupScheduler(): void {
  const raw = process.env.MOOR_CLEANUP_DANGLING_INTERVAL_HOURS;
  if (!raw) return;
  const hours = parseIntervalHours(raw);
  if (hours === null) {
    writeWarn(
      `[cleanup-scheduler] ignored MOOR_CLEANUP_DANGLING_INTERVAL_HOURS=${raw}: ` +
        `must be a positive number between ${MIN_HOURS} and ${MAX_HOURS} hours`,
    );
    return;
  }
  const intervalMs = hours * 3_600_000;
  writeLog(`[cleanup-scheduler] enabled: dangling image cleanup every ${hours}h`);
  intervalHandle = setInterval(() => {
    void runScheduledCleanup();
  }, intervalMs);
}

export function stopCleanupScheduler(): void {
  if (intervalHandle !== null) {
    clearInterval(intervalHandle);
    intervalHandle = null;
  }
}

export function _setCycleRunningForTest(value: boolean): void {
  cycleRunning = value;
}
