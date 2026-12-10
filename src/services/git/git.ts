// The worker's only Git entry point: `git` with argument arrays (never a shell string), the user's Git
// configuration, no prompts, repository hooks disabled and a time bound per command. Agents' own Git use
// never goes through here.
import { spawn } from "node:child_process";
import { sleep } from "../../lib/time.ts";

export class GitError extends Error {
  readonly args: readonly string[];
  readonly code: number | null;
  readonly stderr: string;

  constructor(args: readonly string[], code: number | null, stderr: string, options?: { cause?: unknown }) {
    super(`git ${args.join(" ")} failed (${code ?? "killed"}): ${stderr.trim().slice(0, 400)}`, options);
    this.name = "GitError";
    this.args = args;
    this.code = code;
    this.stderr = stderr;
  }
}

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface GitOptions {
  /** Return non-zero exits instead of throwing. */
  allowFailure?: boolean;
  timeoutMs?: number;
}

/** Hooks of the user's repository never run on worker operations (no pre-push, post-checkout, ...). */
const NO_HOOKS = ["-c", "core.hooksPath=/dev/null"] as const;
const LOCK_CONTENTION = /cannot lock ref|unable to create '[^']*\.lock'|failed to lock|unable to lock/i;
const LOCK_RETRY_DELAYS_MS = [100, 400, 1_000] as const;
const DEFAULT_TIMEOUT_MS = 120_000;
const OUTPUT_CAP = 16 * 1024 * 1024;

function gitEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined && !key.startsWith("GINKGO_")) env[key] = value;
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_SSH_COMMAND ??= "ssh -o BatchMode=yes";
  env.LC_ALL = "C";
  return env;
}

function killGroup(pid: number | undefined): void {
  if (!pid) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // The group is already gone.
  }
}

/** One `git` run in its own process group; on timeout the whole group (ssh, credential helpers) is killed. */
function runOnce(full: readonly string[], timeoutMs: number): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", full, { stdio: ["ignore", "pipe", "pipe"], detached: true, env: gitEnv() });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let size = 0;
    const collect = (into: Buffer[]) => (chunk: Buffer) => {
      size += chunk.length;
      if (size <= OUTPUT_CAP) into.push(chunk);
    };
    child.stdout.on("data", collect(out));
    child.stderr.on("data", collect(err));
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child.pid);
    }, timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(new GitError(full, null, error.message, { cause: error }));
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new GitError(full, null, "timed out"));
        return;
      }
      resolve({ code: code ?? 1, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") });
    });
  });
}

/** Run `git -C <cwd> <args>`. Lock contention is retried a few times. Throws GitError on failure unless allowed. */
export async function git(cwd: string, args: readonly string[], options: GitOptions = {}): Promise<GitResult> {
  const full = [...NO_HOOKS, "-C", cwd, ...args];
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let result = await runOnce(full, timeoutMs);
  for (const wait of LOCK_RETRY_DELAYS_MS) {
    if (result.code === 0 || !LOCK_CONTENTION.test(`${result.stderr}\n${result.stdout}`)) break;
    await sleep(wait);
    result = await runOnce(full, timeoutMs);
  }
  if (result.code !== 0 && !options.allowFailure) throw new GitError(args, result.code, result.stderr || result.stdout);
  return result;
}

/** Trimmed stdout of a successful command. */
export async function gitOut(cwd: string, args: readonly string[], options: GitOptions = {}): Promise<string> {
  return (await git(cwd, args, options)).stdout.trim();
}

/** Access denied by the remote (X3): authentication, authorization, or a repository that does not exist for us. */
const ACCESS_DENIED = [
  "permission denied",
  "repository not found",
  "authentication failed",
  "could not read username",
  "could not read password",
  "access denied",
  "access to this repository",
  "does not appear to be a git repository",
  "the requested url returned error: 403",
  "the requested url returned error: 401",
  "the requested url returned error: 404",
  "host key verification failed",
] as const;

/** Git's answer for a local path that is not a repository ("repository 'x' does not exist"); remotes say "not found". */
export function isMissingLocalRepository(error: unknown): boolean {
  if (!(error instanceof GitError)) return false;
  const text = error.stderr.toLowerCase();
  return text.includes("repository") && text.includes("does not exist");
}

export function isAccessDenied(error: unknown): boolean {
  if (!(error instanceof GitError)) return false;
  const text = error.stderr.toLowerCase();
  return ACCESS_DENIED.some((s) => text.includes(s)) || isMissingLocalRepository(error);
}
