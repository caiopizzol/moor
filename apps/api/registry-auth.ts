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
