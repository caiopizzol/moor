import { isJsonObject } from "./http";

export type LoadInfo = {
  one_min: number;
  cores: number;
  normalized_percent: number;
};

export type DockerDiskCategory = {
  bytes: number;
  reclaimable_bytes: number;
  count: number;
  unused_count: number;
};

export type DockerDisk = {
  images: DockerDiskCategory;
  containers: DockerDiskCategory & { stopped_count: number };
  volumes: DockerDiskCategory;
  build_cache: { bytes: number; reclaimable_bytes: number; count: number };
};

export type SystemDfResponse = {
  LayersSize?: number;
  Images?: Array<{ Id: string; Size: number; SharedSize: number; Containers: number }> | null;
  Containers?: Array<{
    Id: string;
    SizeRw?: number;
    SizeRootFs?: number;
    State: string;
  }> | null;
  Volumes?: Array<{
    Name: string;
    UsageData?: { Size: number; RefCount: number } | null;
  }> | null;
  BuildCache?: Array<{ ID: string; Size: number; InUse: boolean; Shared: boolean }> | null;
};

export function computeLoadPercent(load1m: number, cores: number): number {
  if (!Number.isFinite(load1m) || cores <= 0) return 0;
  return Math.min(100, Math.round((load1m / cores) * 100));
}

export function parseLoadAvg(raw: string): number {
  const first = raw.split(/\s+/)[0] ?? "";
  return Number.parseFloat(first);
}

export function parseProcUptime(raw: string): string {
  const seconds = Number.parseFloat(raw.split(/\s+/)[0] ?? "");
  if (!Number.isFinite(seconds) || seconds < 0) return "";

  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);

  const parts: string[] = [];
  if (days > 0) parts.push(`${days} day${days === 1 ? "" : "s"}`);
  if (hours > 0) parts.push(`${hours} hour${hours === 1 ? "" : "s"}`);
  if (minutes > 0 || parts.length === 0) {
    parts.push(`${minutes} minute${minutes === 1 ? "" : "s"}`);
  }
  return parts.join(", ");
}

export type MemInfo = { totalBytes: number; usedBytes: number; percent: number };

export function parseProcMeminfo(raw: string): MemInfo | null {
  const map = new Map<string, number>();
  for (const line of raw.split("\n")) {
    const m = line.match(/^(\w+):\s+(\d+)\s*kB/);
    const key = m?.[1];
    const kb = m?.[2];
    if (key !== undefined && kb !== undefined) map.set(key, Number.parseInt(kb, 10) * 1024);
  }
  const total = map.get("MemTotal");
  if (!total || total <= 0) return null;
  const available = map.get("MemAvailable") ?? map.get("MemFree");
  if (available === undefined) return null;
  const used = Math.max(0, total - available);
  return { totalBytes: total, usedBytes: used, percent: Math.round((used / total) * 100) };
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" ? value : fallback;
}

function objectArray(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value) ? value.filter(isJsonObject) : [];
}

export function parseSystemDfResponse(value: unknown): SystemDfResponse | null {
  if (!isJsonObject(value)) return null;
  return {
    LayersSize: typeof value.LayersSize === "number" ? value.LayersSize : undefined,
    Images: objectArray(value.Images).map((image) => ({
      Id: typeof image.Id === "string" ? image.Id : "",
      Size: numberOr(image.Size, 0),
      SharedSize: numberOr(image.SharedSize, 0),
      Containers: numberOr(image.Containers, 0),
    })),
    Containers: objectArray(value.Containers).map((container) => ({
      Id: typeof container.Id === "string" ? container.Id : "",
      SizeRw: typeof container.SizeRw === "number" ? container.SizeRw : undefined,
      SizeRootFs: typeof container.SizeRootFs === "number" ? container.SizeRootFs : undefined,
      State: typeof container.State === "string" ? container.State : "",
    })),
    Volumes: objectArray(value.Volumes).map((volume) => {
      const usage = volume.UsageData;
      return {
        Name: typeof volume.Name === "string" ? volume.Name : "",
        UsageData:
          isJsonObject(usage) &&
          typeof usage.Size === "number" &&
          typeof usage.RefCount === "number"
            ? { Size: usage.Size, RefCount: usage.RefCount }
            : null,
      };
    }),
    BuildCache: objectArray(value.BuildCache).map((entry) => ({
      ID: typeof entry.ID === "string" ? entry.ID : "",
      Size: numberOr(entry.Size, 0),
      InUse: entry.InUse === true,
      Shared: entry.Shared === true,
    })),
  };
}

export function parseSystemDf(raw: SystemDfResponse): DockerDisk {
  const images = raw.Images ?? [];
  const containers = raw.Containers ?? [];
  const volumes = raw.Volumes ?? [];
  const buildCache = raw.BuildCache ?? [];

  let imagesPerSum = 0;
  let imagesReclaimable = 0;
  let imagesUnused = 0;
  for (const img of images) {
    const unique = Math.max(0, (img.Size ?? 0) - (img.SharedSize ?? 0));
    imagesPerSum += unique;
    if ((img.Containers ?? 0) === 0) {
      imagesReclaimable += unique;
      imagesUnused++;
    }
  }
  const imagesBytes = raw.LayersSize ?? imagesPerSum;

  let containersBytes = 0;
  let containersReclaimable = 0;
  let containersStopped = 0;
  for (const c of containers) {
    const rw = c.SizeRw ?? 0;
    containersBytes += rw;
    if (c.State !== "running") {
      containersReclaimable += rw;
      containersStopped++;
    }
  }

  let volumesBytes = 0;
  let volumesReclaimable = 0;
  let volumesUnused = 0;
  for (const v of volumes) {
    const usage = v.UsageData;
    if (!usage) continue;
    const safeSize = usage.Size < 0 ? 0 : usage.Size;
    volumesBytes += safeSize;
    if (usage.RefCount === 0) {
      volumesReclaimable += safeSize;
      volumesUnused++;
    }
  }

  let cacheBytes = 0;
  let cacheReclaimable = 0;
  let cacheCount = 0;
  for (const entry of buildCache) {
    if (entry.Shared) continue;
    const size = entry.Size ?? 0;
    cacheBytes += size;
    cacheCount++;
    if (!entry.InUse) cacheReclaimable += size;
  }

  return {
    images: {
      bytes: imagesBytes,
      reclaimable_bytes: imagesReclaimable,
      count: images.length,
      unused_count: imagesUnused,
    },
    containers: {
      bytes: containersBytes,
      reclaimable_bytes: containersReclaimable,
      count: containers.length,
      unused_count: containersStopped,
      stopped_count: containersStopped,
    },
    volumes: {
      bytes: volumesBytes,
      reclaimable_bytes: volumesReclaimable,
      count: volumes.length,
      unused_count: volumesUnused,
    },
    build_cache: {
      bytes: cacheBytes,
      reclaimable_bytes: cacheReclaimable,
      count: cacheCount,
    },
  };
}
