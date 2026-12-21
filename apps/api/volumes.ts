export const MAX_VOLUME_NAME_LENGTH = 64;
export const MAX_DOCKER_NAME_LENGTH = 255;

const VOLUME_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;

const FORBIDDEN_TARGETS_EXACT = new Set(["/", "/proc", "/sys", "/dev"]);
const FORBIDDEN_TARGET_PREFIXES = ["/proc/", "/sys/", "/dev/"];

export function validateVolumeName(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0) {
    return "volume name is required";
  }
  if (value.length > MAX_VOLUME_NAME_LENGTH) {
    return `volume name must be <= ${MAX_VOLUME_NAME_LENGTH} characters`;
  }
  if (!VOLUME_NAME_RE.test(value)) {
    return "volume name must start alphanumeric; allowed chars: a-z A-Z 0-9 _ -";
  }
  return null;
}

export function validateVolumeTarget(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0) {
    return "volume target path is required";
  }
  if (!value.startsWith("/")) {
    return "volume target must be an absolute path (starting with /)";
  }
  if (/\s/.test(value)) {
    return "volume target must not contain whitespace";
  }

  if (value.split("/").some((seg) => seg === "..")) {
    return "volume target must not contain '..'";
  }
  if (FORBIDDEN_TARGETS_EXACT.has(value)) {
    return `volume target ${value} is not allowed (would mount over a critical container surface)`;
  }
  for (const prefix of FORBIDDEN_TARGET_PREFIXES) {
    if (value === prefix || value.startsWith(prefix)) {
      return `volume target ${value} is not allowed (under ${prefix})`;
    }
  }
  return null;
}

export function buildDockerName(projectName: string, volumeName: string): string {
  return `moor-${projectName}-${volumeName}`;
}

export function validateDockerName(dockerName: string): string | null {
  if (dockerName.length > MAX_DOCKER_NAME_LENGTH) {
    return `generated Docker volume name "${dockerName}" exceeds ${MAX_DOCKER_NAME_LENGTH} characters; use a shorter project or volume name`;
  }
  return null;
}
