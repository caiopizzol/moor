export function buildXRegistryAuth(
  username: string,
  password: string,
  serverAddress: string,
): string {
  const payload = { username, password, serveraddress: serverAddress };
  return Buffer.from(JSON.stringify(payload))
    .toString("base64")
    .replaceAll("+", "-")
    .replaceAll("/", "_");
}

export type SecretKind = "github_classic_pat" | "github_fine_grained_pat" | "unknown";

export function deriveSecretKind(secret: string): SecretKind {
  if (secret.startsWith("ghp_")) return "github_classic_pat";
  if (secret.startsWith("github_pat_")) return "github_fine_grained_pat";
  return "unknown";
}

export function buildPullAuthHeaders(
  parsed: { serverAddress: string },
  credential: { username: string; secret: string } | null,
): Record<string, string> {
  if (!credential) return {};
  return {
    "X-Registry-Auth": buildXRegistryAuth(
      credential.username,
      credential.secret,
      parsed.serverAddress,
    ),
  };
}
