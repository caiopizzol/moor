export type CredentialState = "active" | "failed";

export type SecretKind = "github_classic_pat" | "github_fine_grained_pat" | "unknown";

export function deriveSecretKind(secret: string): SecretKind {
  if (secret.startsWith("ghp_")) return "github_classic_pat";
  if (secret.startsWith("github_pat_")) return "github_fine_grained_pat";
  return "unknown";
}

export function normalizeHostname(host: string): string {
  return host.trim().toLowerCase();
}
