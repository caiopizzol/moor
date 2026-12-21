import { cpus, totalmem } from "node:os";

let cached: { totalMemoryBytes: number; cpuCores: number } | null = null;

export function getHostInfo(): { totalMemoryBytes: number; cpuCores: number } {
  if (!cached) {
    cached = { totalMemoryBytes: totalmem(), cpuCores: cpus().length };
  }
  return cached;
}

export function hostTotalMemoryMb(): number {
  return Math.floor(getHostInfo().totalMemoryBytes / (1024 * 1024));
}
