import { describe, expect, test } from "bun:test";
import { type LsRemoteRunResult, parseLsRemoteOutput, runGitLsRemote } from "./git-ls-remote";

function run(overrides: Partial<LsRemoteRunResult>): LsRemoteRunResult {
  return {
    exitCode: 0,
    stdout: "",
    stderr: "",
    timedOut: false,
    ...overrides,
  };
}

describe("parseLsRemoteOutput - success", () => {
  test("HEAD with symref returns default_branch and head_sha", () => {
    const out = parseLsRemoteOutput(
      run({
        stdout: "ref: refs/heads/main\tHEAD\n0123456789abcdef0123456789abcdef01234567\tHEAD\n",
      }),
      { hasCredential: false },
    );
    expect(out.ok).toBe(true);
    if (out.ok) {
      expect(out.default_branch).toBe("main");
      expect(out.head_sha).toBe("0123456789abcdef0123456789abcdef01234567");
    }
  });

  test("specific ref query returns ref_sha", () => {
    const out = parseLsRemoteOutput(
      run({
        stdout:
          "ref: refs/heads/main\tHEAD\nabcdef1234567890abcdef1234567890abcdef12\trefs/heads/feature\n",
      }),
      { ref: "refs/heads/feature", hasCredential: false },
    );
    expect(out.ok).toBe(true);
    if (out.ok) {
      expect(out.ref_sha).toBe("abcdef1234567890abcdef1234567890abcdef12");
    }
  });

  test("a tag or pull request ref counts as found; a longer or nested name does not", () => {
    const sha = "abcdef1234567890abcdef1234567890abcdef12";
    const parse = (branch: string, listed: string) =>
      parseLsRemoteOutput(run({ stdout: `${sha}\t${listed}\n` }), {
        ref: `refs/heads/${branch}`,
        hasCredential: false,
      });
    expect(parse("v1.0", "refs/tags/v1.0")).toMatchObject({ ok: true, ref_sha: sha });
    expect(parse("pull/7/head", "refs/pull/7/head")).toMatchObject({ ok: true, ref_sha: sha });
    expect(parse("dev", "refs/heads/dev-2")).toEqual({ ok: false, code: "branch_not_found" });
    expect(parse("dev", "refs/remotes/x/refs/heads/dev")).toEqual({
      ok: false,
      code: "branch_not_found",
    });
  });

  test("requested ref absent → branch_not_found", () => {
    const out = parseLsRemoteOutput(run({ stdout: "" }), {
      ref: "refs/heads/missing-branch",
      hasCredential: true,
    });
    expect(out).toEqual({ ok: false, code: "branch_not_found" });
  });

  test("default branch with unusual name (e.g. trunk) is parsed", () => {
    const out = parseLsRemoteOutput(
      run({
        stdout: "ref: refs/heads/trunk\tHEAD\nabc123def456abc123def456abc123def456abc1\tHEAD\n",
      }),
      { hasCredential: false },
    );
    if (out.ok) expect(out.default_branch).toBe("trunk");
  });
});

test("a fully qualified ref matches only that ref", () => {
  const sha = "0123456789abcdef0123456789abcdef01234567";
  const run = { exitCode: 0, stdout: `${sha}\trefs/heads/dev\n`, stderr: "", timedOut: false };
  const parse = (ref: string) => parseLsRemoteOutput(run, { ref, hasCredential: false });

  expect(parse("refs/heads/refs/heads/dev")).toMatchObject({ ok: true, ref_sha: sha });
  expect(parse("refs/heads/refs/heads/gone")).toEqual({ ok: false, code: "branch_not_found" });
  expect(parse("refs/heads/refs/tags/dev")).toEqual({ ok: false, code: "branch_not_found" });
});

describe("parseLsRemoteOutput - errors", () => {
  test("timeout → network_unreachable", () => {
    const out = parseLsRemoteOutput(run({ exitCode: null, timedOut: true }), {
      hasCredential: false,
    });
    expect(out).toEqual({ ok: false, code: "network_unreachable" });
  });

  test("auth failure with credential → clone_auth_failed", () => {
    const out = parseLsRemoteOutput(
      run({ exitCode: 128, stderr: "fatal: Authentication failed for 'https://...'" }),
      { hasCredential: true },
    );
    expect(out).toEqual({ ok: false, code: "clone_auth_failed" });
  });

  test("auth required without credential → source_access_denied_or_not_found", () => {
    const out = parseLsRemoteOutput(
      run({ exitCode: 128, stderr: "fatal: could not read Username for 'https://github.com'" }),
      { hasCredential: false },
    );
    expect(out).toEqual({ ok: false, code: "source_access_denied_or_not_found" });
  });

  test("terminal prompts disabled (GIT_TERMINAL_PROMPT=0) without cred → access_denied_or_not_found", () => {
    const out = parseLsRemoteOutput(
      run({ exitCode: 128, stderr: "fatal: could not read Username; terminal prompts disabled" }),
      { hasCredential: false },
    );
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.code).toBe("source_access_denied_or_not_found");
  });

  test("repository not found with credential → repo_not_found_or_not_scoped", () => {
    const out = parseLsRemoteOutput(
      run({ exitCode: 128, stderr: "remote: Repository not found.\nfatal: ..." }),
      { hasCredential: true },
    );
    expect(out).toEqual({ ok: false, code: "repo_not_found_or_not_scoped" });
  });

  test("repository not found without credential → access_denied_or_not_found", () => {
    const out = parseLsRemoteOutput(
      run({ exitCode: 128, stderr: "remote: Repository not found.\nfatal: ..." }),
      { hasCredential: false },
    );
    expect(out).toEqual({ ok: false, code: "source_access_denied_or_not_found" });
  });

  test("network unreachable", () => {
    const out = parseLsRemoteOutput(
      run({
        exitCode: 128,
        stderr:
          "fatal: unable to access 'https://github.com/foo/bar/': Could not resolve host: github.com",
      }),
      { hasCredential: true },
    );
    expect(out).toEqual({ ok: false, code: "network_unreachable" });
  });

  test("HTTP 403 is a refusal, not proof that the credential is bad", () => {
    const refused = run({
      exitCode: 128,
      stderr:
        "fatal: unable to access 'https://github.com/a/b/': The requested URL returned error: 403",
    });
    expect(parseLsRemoteOutput(refused, { hasCredential: true })).toEqual({
      ok: false,
      code: "repo_not_found_or_not_scoped",
    });
    expect(parseLsRemoteOutput(refused, { hasCredential: false })).toEqual({
      ok: false,
      code: "source_access_denied_or_not_found",
    });
  });

  test("unknown failure → git_error", () => {
    const out = parseLsRemoteOutput(
      run({ exitCode: 128, stderr: "fatal: some new error we don't classify yet" }),
      { hasCredential: true },
    );
    expect(out).toEqual({ ok: false, code: "git_error" });
  });
});

describe("runGitLsRemote", () => {
  test("a Git host that never answers is given up on at the timeout", async () => {
    const release = Promise.withResolvers<Response>();
    const server = Bun.serve({ port: 0, fetch: () => release.promise });
    try {
      const result = await runGitLsRemote({
        url: `http://localhost:${server.port}/acme/app`,
        timeoutMs: 500,
      });
      expect(result.timedOut).toBe(true);
    } finally {
      release.resolve(new Response(null, { status: 503 }));
      await server.stop(true);
    }
  }, 4000);
});
