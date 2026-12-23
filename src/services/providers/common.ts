// Shared adapter helpers: the short instruction, the provider environment, version probes and envelopes.
import { execFile } from "node:child_process";
import { isRecord } from "../../lib/decode.ts";
import { redactSecrets } from "../../lib/redact.ts";
import type { Capture } from "../supervisor/supervisor.ts";
import type { LaunchInput, ProviderOutcome, UsageReport } from "./types.ts";

/** The command-line instruction; the full prompt is prompt.md, so task text never appears in argv. */
export function instruction(promptPath: string): string {
  return `Read and follow the Ginkgo instructions in ${promptPath}. Write result.md exactly as they require.`;
}

function isWithheld(key: string): boolean {
  return key.startsWith("GINKGO_") || /^PG[A-Z]/.test(key) || key.startsWith("POSTGRES_") || key === "DATABASE_URL" || key.endsWith("_DATABASE_URL");
}

/**
 * The worker environment without Ginkgo control and database variables and without the owner's `worker.env_unset`
 * names, with TMPDIR at the scratch dir.
 */
export function providerEnv(base: Record<string, string | undefined>, input: LaunchInput): Record<string, string> {
  const unset = new Set(input.envUnset ?? []);
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) if (value !== undefined && !isWithheld(key) && !unset.has(key)) env[key] = value;
  env.TMPDIR = input.scratchDir;
  return env;
}

const VERSION_TOKEN = /\b([0-9]+\.[0-9]+\.[0-9]+)\b/;

/** `<executable> --version` with a bound; the version token, or a thrown error when it is not usable. */
export function probeVersion(executable: string, env: Record<string, string | undefined>, timeoutMs = 20_000): Promise<string> {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) if (value !== undefined && !isWithheld(key)) clean[key] = value;
  return new Promise((resolve, reject) => {
    execFile(executable, ["--version"], { env: clean, timeout: timeoutMs, maxBuffer: 64 * 1024 }, (error, stdout) => {
      if (error) {
        reject(new Error(`${executable} --version failed`, { cause: error }));
        return;
      }
      const match = VERSION_TOKEN.exec(stdout);
      if (!match?.[1]) reject(new Error(`${executable} --version printed no version`));
      else resolve(match[1]);
    });
  });
}

export function parseEnvelope(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

/** The JSON envelope printed last; a truncated capture keeps the tail, so read the last line then. */
export function captureEnvelope(capture: Capture): Record<string, unknown> | null {
  const whole = capture.stdoutTruncated ? null : parseEnvelope(capture.stdout.trim());
  return whole ?? parseEnvelope(capture.stdout.trimEnd().split("\n").pop() ?? "");
}

export function abnormalExit(capture: Capture): string | null {
  if (capture.spawnError) return capture.spawnError;
  if (capture.signal) return `terminated by ${capture.signal}`;
  if (capture.exitCode !== 0) return `exited with ${String(capture.exitCode)}`;
  return null;
}

export function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : 0;
}

export function record(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

/** A provider session id from its output: a short token without spaces or option dashes, else null. */
export function sessionToken(value: unknown): string | null {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value) ? value : null;
}

/**
 * Provider text that means it cannot run a session on this machine at the moment: no login or credentials, or an
 * exhausted quota or usage limit (NG4). A heuristic over the provider's own messages; rate limits and everything
 * else stay ordinary provider errors.
 */
const UNAVAILABLE =
  /usage limit|out of usage|increase your limit|hit your [\w -]*limit|limit reached|limit · resets|quota|credit balance|out of credits|not logged in|please (run )?\/?log ?in|log in again|invalid api key|authentication (failed|required|error)|unauthenticated|unauthorized|\b401\b/i;

/**
 * The provider's own API cannot be reached from this machine (F9, spec v2.6.0 D3): its `[unavailable]` error tag, or
 * a DNS failure for the provider's API host. Anchored to the tag and the host so that a network error of the code or
 * tests the agent ran in the workspace (localhost, a database, a registry) stays an ordinary error.
 */
const PROVIDER_UNREACHABLE = [/^\s*(?:error:\s*)?\[unavailable\]/im, /getaddrinfo (?:ENOTFOUND|EAI_AGAIN) api\d*\.cursor\.sh(?![\w.-])/i];

/** Whether provider text says it cannot run a session here now (see UNAVAILABLE and PROVIDER_UNREACHABLE). */
export function isUnavailableText(text: string): boolean {
  return UNAVAILABLE.test(text) || PROVIDER_UNREACHABLE.some((pattern) => pattern.test(text));
}

/**
 * A failed session with a short detail (the reason and the end of stderr, with common token patterns redacted: it
 * goes to the server and the log, R-20). It is "unavailable" when the CLI could not be started at all or its messages
 * say it cannot run here (see isUnavailableText), otherwise an ordinary "error".
 */
export function failure(reason: string, capture: Capture, usage: UsageReport | null, extra = ""): ProviderOutcome {
  // Redact before cutting the tail: a cut could drop a token's prefix (`ghp_`) and leave the rest unrecognised.
  const stderr = redactSecrets(capture.stderr.trim().slice(-4_000)).slice(-600);
  const detail = redactSecrets([reason, extra, stderr ? `stderr: ${stderr}` : ""].filter(Boolean).join("; ")).slice(0, 2_000);
  const unavailable = capture.spawnError !== null || isUnavailableText(`${reason}\n${extra}\n${capture.stderr.slice(-4_000)}`);
  return { kind: unavailable ? "unavailable" : "error", detail, usage };
}
