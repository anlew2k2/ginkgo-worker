// Shared adapter helpers: the short instruction, the provider environment, version probes and envelopes.
import { execFile } from "node:child_process";
import { isRecord } from "../../lib/decode.ts";
import type { Capture } from "../supervisor/supervisor.ts";
import type { LaunchInput, ProviderOutcome, UsageReport } from "./types.ts";

/** The command-line instruction; the full prompt is prompt.md, so task text never appears in argv. */
export function instruction(promptPath: string): string {
  return `Read and follow the Ginkgo instructions in ${promptPath}. Write result.md exactly as they require.`;
}

function isWithheld(key: string): boolean {
  return key.startsWith("GINKGO_") || /^PG[A-Z]/.test(key) || key.startsWith("POSTGRES_") || key === "DATABASE_URL" || key.endsWith("_DATABASE_URL");
}

/** The worker environment without Ginkgo control and database variables, with TMPDIR at the scratch dir. */
export function providerEnv(base: Record<string, string | undefined>, input: LaunchInput): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) if (value !== undefined && !isWithheld(key)) env[key] = value;
  env.TMPDIR = input.scratchDir;
  return withPushGuard(env);
}

/** Address an agent's `git push` to origin is redirected to; the scheme does not exist, so the push fails. */
export const DISABLED_PUSH_URL = "ginkgo-agents-must-not-push://disabled";

/**
 * Mistake guard, not a security boundary: through GIT_CONFIG_COUNT the agent's Git sees `push.default=nothing` and
 * an origin push URL that cannot work, so an accidental `git push` fails. The agent still holds the user's
 * credentials. The worker's own Git calls never get this environment.
 */
export function withPushGuard(env: Record<string, string>): Record<string, string> {
  const existing = Number(env.GIT_CONFIG_COUNT ?? "0");
  const start = Number.isSafeInteger(existing) && existing >= 0 ? existing : 0;
  const guards: [string, string][] = [
    ["remote.origin.pushurl", DISABLED_PUSH_URL],
    ["push.default", "nothing"],
  ];
  const out = { ...env };
  guards.forEach(([key, value], i) => {
    out[`GIT_CONFIG_KEY_${start + i}`] = key;
    out[`GIT_CONFIG_VALUE_${start + i}`] = value;
  });
  out.GIT_CONFIG_COUNT = String(start + guards.length);
  return out;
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

/** Short failure detail: the reason and the end of stderr. */
export function failure(reason: string, capture: Capture, usage: UsageReport | null, extra = ""): ProviderOutcome {
  const stderr = capture.stderr.trim().slice(-600);
  const detail = [reason, extra, stderr ? `stderr: ${stderr}` : ""].filter(Boolean).join("; ");
  return { kind: "error", detail: detail.slice(0, 2_000), usage };
}
