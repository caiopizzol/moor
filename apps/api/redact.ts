export type StoredProject = {
  id: number;
  name: string;
  github_url: string | null;
  docker_image: string | null;
  branch: string | null;
  dockerfile: string | null;
  image_tag: string | null;
  container_id: string | null;
  status: string;
  domain: string | null;
  domain_port: number | null;
  restart_policy: string | null;
  source_credential_id: number | null;
  created_at: string;
};

export function redactCredentials(url: string | null | undefined): string | null | undefined {
  if (url === null || url === undefined) return url;
  if (url === "") return url;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  if (!parsed.username && !parsed.password) return url;
  parsed.username = "";
  parsed.password = "";
  return parsed.toString();
}

export function serializeProject<T extends { github_url?: string | null }>(row: T): T {
  if (!row.github_url) return row;
  const redacted = redactCredentials(row.github_url);
  if (redacted === row.github_url) return row;
  return { ...row, github_url: redacted };
}

export function redactCredentialsInText(text: string): string {
  return text.replace(/(https?:\/\/)[^/\s@'"]+(?::[^/\s@'"]*)?@/g, "$1");
}

export function redactDockerBuildPath(path: string): string {
  const qIdx = path.indexOf("?");
  if (qIdx === -1) return path;
  const params = new URLSearchParams(path.slice(qIdx + 1));
  const remote = params.get("remote");
  if (!remote) return path;

  const redacted = redactCredentials(remote);
  if (redacted === remote || redacted === undefined || redacted === null) return path;
  params.set("remote", redacted);
  return `${path.slice(0, qIdx)}?${params.toString()}`;
}

export function reconcileGithubUrl(
  incoming: string | null | undefined,
  stored: string | null | undefined,
): { skip: boolean } {
  if (!stored) return { skip: false };
  if (incoming === undefined) return { skip: false };
  const redactedStored = redactCredentials(stored);
  return { skip: incoming === redactedStored };
}
