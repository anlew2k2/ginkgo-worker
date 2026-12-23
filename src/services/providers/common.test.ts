import { describe, expect, it } from "vitest";
import type { Capture } from "../supervisor/supervisor.ts";
import { failure, isUnavailableText, providerEnv } from "./common.ts";

// The stderr cursor-agent printed when the host woke from sleep before DNS was back (campaign v2.5.0, L1a run 1).
const REAL_DNS_FAILURE = "Error: [unavailable] getaddrinfo ENOTFOUND api2.cursor.sh";
const REAL_CURSOR_OUT_OF_USAGE =
  "Error: Increase limits for faster responses: You're out of usage. Switch to Auto, or ask your admin to increase your limit to continue.";

const capture = (stderr: string): Capture => ({
  exitCode: 1,
  signal: null,
  stdout: "",
  stderr,
  stdoutTruncated: false,
  stderrTruncated: false,
  stopped: null,
  groupExit: "CONFIRMED",
  spawnError: null,
  durationMs: 1,
});

describe("isUnavailableText: the provider cannot be reached (F9, D3)", () => {
  it.each([
    REAL_DNS_FAILURE,
    "getaddrinfo ENOTFOUND api2.cursor.sh",
    "Error: getaddrinfo ENOTFOUND api.cursor.sh",
    "getaddrinfo EAI_AGAIN api5.cursor.sh",
    "[unavailable] connection reset",
    "exited with 1\n\nError: [unavailable] network error",
  ])("is unavailable: %s", (text) => {
    expect(isUnavailableText(text)).toBe(true);
  });

  it.each([
    "getaddrinfo ENOTFOUND localhost",
    "Error: getaddrinfo ENOTFOUND postgres",
    "npm ERR! getaddrinfo ENOTFOUND registry.npmjs.org",
    "getaddrinfo ENOTFOUND api.cursor.sh.example.com",
    "getaddrinfo ENOTFOUND api2.cursor.sh-mirror.internal",
    "dial tcp: lookup db on 127.0.0.11:53: no such host",
    "connect ECONNREFUSED 127.0.0.1:5432",
    "the request to api2.cursor.sh timed out",
    "test output: status [unavailable] expected",
    "API Error: 500 overloaded",
  ])("stays an ordinary error: %s", (text) => {
    expect(isUnavailableText(text)).toBe(false);
  });
});

describe("failure()", () => {
  it("classifies the real DNS failure of the provider API as unavailable", () => {
    expect(failure("exited with 1", capture(REAL_DNS_FAILURE), null)).toMatchObject({ kind: "unavailable" });
  });

  it("classifies Cursor out-of-usage stderr as unavailable (NG4)", () => {
    expect(isUnavailableText(REAL_CURSOR_OUT_OF_USAGE)).toBe(true);
    expect(failure("exited with 1", capture(REAL_CURSOR_OUT_OF_USAGE), null)).toMatchObject({ kind: "unavailable" });
  });

  it("keeps a workspace network error an ordinary error", () => {
    expect(failure("exited with 1", capture("FAIL ./internal/x: getaddrinfo ENOTFOUND postgres"), null)).toMatchObject({ kind: "error" });
  });

  it("redacts tokens in the stderr tail it sends to the server (R-20)", () => {
    const stderr =
      "fatal: could not push with ghp_abcdefghijklmnopqrstuvwxyz0123456789\nAuthorization: Bearer abcdefgh1234567890abcdefgh\nkey AKIAIOSFODNN7EXAMPLE";
    const outcome = failure("exited with 128", capture(stderr), null, "used sk-ant-api03-secretsecret");
    expect(outcome.kind).toBe("error");
    const detail = outcome.kind === "ok" ? "" : outcome.detail;
    expect(detail).toContain("ghp_[REDACTED]");
    expect(detail).toContain("Bearer [REDACTED]");
    expect(detail).toContain("sk-ant-[REDACTED]");
    expect(detail).not.toMatch(/abcdefghijklmnopqrstuvwxyz0123456789|abcdefgh1234567890abcdefgh|AKIAIOSFODNN7EXAMPLE|secretsecret/);
  });

  it("redacts the stderr tail before cutting it, so a token cut at the boundary does not leak", () => {
    const secret = "q".repeat(36);
    const stderr = `ghp_${secret}${"-".repeat(562)}`; // the last 600 characters start two into the token
    const outcome = failure("exited with 1", capture(stderr), null);
    expect(outcome.kind === "ok" ? "" : outcome.detail).not.toContain(secret.slice(0, 20));
  });
});

describe("providerEnv", () => {
  const launch = { promptPath: "/a/prompt.md", attemptDir: "/a", workdir: "/r", scratchDir: "/a/tmp", readableDirs: [] };
  const base = { PATH: "/bin", GH_TOKEN: "ghp_x", GINKGO_HOME: "/g", DATABASE_URL: "postgres://x", HOME: "/h" };

  it("withholds Ginkgo and database variables and sets TMPDIR", () => {
    expect(providerEnv(base, launch)).toEqual({ PATH: "/bin", GH_TOKEN: "ghp_x", HOME: "/h", TMPDIR: "/a/tmp" });
  });

  it("removes the names in worker.env_unset, so `gh` falls back to its keyring account", () => {
    expect(providerEnv(base, { ...launch, envUnset: ["GH_TOKEN", "NOT_SET"] })).toEqual({ PATH: "/bin", HOME: "/h", TMPDIR: "/a/tmp" });
  });
});
