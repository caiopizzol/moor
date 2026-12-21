export type BuildErrorCode = "source_credential_required" | "unknown";

export function classifyBuildError(message: string): BuildErrorCode {
  const lc = message.toLowerCase();
  if (
    /authentication failed|invalid username or password|terminal prompts disabled|could not read username|fatal: authentication/i.test(
      lc,
    )
  ) {
    return "source_credential_required";
  }
  return "unknown";
}
