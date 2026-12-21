import { getHostInfo, hostTotalMemoryMb } from "./host-info";

export const MIN_MEMORY_LIMIT_MB = 6;

export const MIN_CPUS = 0.001;

export function validateMemoryLimitMb(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "number" || !Number.isInteger(value)) {
    return "memory_limit_mb must be an integer or null";
  }
  if (value < MIN_MEMORY_LIMIT_MB) {
    return `memory_limit_mb must be >= ${MIN_MEMORY_LIMIT_MB} (Docker's minimum)`;
  }
  const max = hostTotalMemoryMb();
  if (max > 0 && value > max) {
    return `memory_limit_mb (${value}) exceeds host total memory (${max} MB)`;
  }
  return null;
}

export function validateCpus(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return "cpus must be a number or null";
  }
  if (value <= 0) return "cpus must be > 0 (use null to clear)";
  if (value < MIN_CPUS) {
    return `cpus must be >= ${MIN_CPUS} (values smaller than this round to Docker NanoCpus=0, which means unlimited; use null to clear)`;
  }
  const max = getHostInfo().cpuCores;
  if (max > 0 && value > max) {
    return `cpus (${value}) exceeds host core count (${max})`;
  }
  return null;
}
