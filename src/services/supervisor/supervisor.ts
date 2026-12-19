// Supervised provider processes (W2). Each provider runs in its own process group, created before any provider
// code runs: a detached `/bin/sh` gate becomes the group leader and blocks on stdin. The worker journals the
// gate's identity, then writes "go", and the gate `exec`s the provider in place (same pid, group and start time).
// So every provider that ever ran has a journal entry, and a restarted worker can stop it (G8).
//
// Stop escalation: SIGTERM to the group, grace, SIGKILL to the group, confirm the group is empty. Members that
// outlive a leader that exited on its own are stopped the same way before the run is reported.
import { spawn, type ChildProcess } from "node:child_process";
import { errnoCode } from "../../lib/decode.ts";
import { Bounded } from "./bounded.ts";
import { stopGroup, type GroupExit } from "./groupControl.ts";
import { removeEntry, writeEntry } from "./journal.ts";
import { groupAlive, identityOf } from "./processIdentity.ts";

export interface SupervisedSpec {
  /** Journal key; the attempt id. */
  key: string;
  /** Provider name, for the journal and logs. */
  label: string;
  executable: string;
  args: readonly string[];
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
}

export interface SupervisorOptions {
  journalDir: string;
  graceMs: number;
  stdoutCap: number;
  stderrCap: number;
  /** Aborting stops the group (cancel, lease lost, shutdown). */
  signal?: AbortSignal;
}

export type StopCause = "timeout" | "aborted";

export interface Capture {
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  /** Why the supervisor stopped the group; null when the provider ended on its own. */
  stopped: StopCause | null;
  groupExit: GroupExit;
  /** Set when the provider could not be started at all (nothing ran). */
  spawnError: string | null;
  durationMs: number;
}

type Exit = { code: number | null; signal: string | null };

const GATE = 'IFS= read -r line || exit 97; [ "$line" = go ] || exit 97; command -v "$0" >/dev/null 2>&1 || exit 127; exec "$0" "$@" </dev/null';
const GATE_REFUSED = 97;
/** Synchronous spawn errors that mean this machine cannot start a process now (permissions, limits, resources). */
const MACHINE_SPAWN_ERRORS: ReadonlySet<string> = new Set(["EPERM", "EACCES", "EAGAIN", "EMFILE", "ENFILE", "ENOMEM", "ENOENT", "ENOSPC"]);
const NOT_FOUND = 127;
/** How long to keep reading pipes after the group is gone. */
const DRAIN_MS = 2_000;
const POLL_MS = 25;

function exitOf(child: ChildProcess): Promise<Exit> {
  return new Promise((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
    child.once("error", () => resolve({ code: null, signal: null }));
  });
}

function streamsClosed(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => child.once("close", () => resolve()));
}

function delay(ms: number): Promise<null> {
  return new Promise((resolve) => setTimeout(() => resolve(null), ms));
}

function emptyCapture(spawnError: string, startedAt: number): Capture {
  return {
    exitCode: null,
    signal: null,
    stdout: "",
    stderr: "",
    stdoutTruncated: false,
    stderrTruncated: false,
    stopped: null,
    groupExit: "CONFIRMED",
    spawnError,
    durationMs: Date.now() - startedAt,
  };
}

/** Run one provider process to completion under supervision. Never throws for provider failures. */
export async function runSupervised(spec: SupervisedSpec, options: SupervisorOptions): Promise<Capture> {
  const startedAt = Date.now();
  if (options.signal?.aborted) return { ...emptyCapture("aborted before start", startedAt), stopped: "aborted" };
  let child: ChildProcess;
  try {
    child = spawn("/bin/sh", ["-c", GATE, spec.executable, ...spec.args], {
      cwd: spec.cwd,
      env: spec.env,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (error) {
    // Node throws some spawn errors synchronously (EPERM, for example) instead of emitting them: nothing ran, so a
    // refusal of this machine is a spawn failure like an asynchronous one. Anything else (an invalid argument, E2BIG)
    // is the worker's own error and stays one.
    if (!MACHINE_SPAWN_ERRORS.has(errnoCode(error) ?? "")) throw error;
    return emptyCapture(`spawn failed: ${error instanceof Error ? error.message : String(error)}`, startedAt);
  }
  const stdout = new Bounded(options.stdoutCap);
  const stderr = new Bounded(options.stderrCap);
  child.stdout?.on("data", (chunk: Buffer) => stdout.add(chunk));
  child.stderr?.on("data", (chunk: Buffer) => stderr.add(chunk));
  child.stdin?.on("error", () => undefined);
  const exited = exitOf(child);
  const closed = streamsClosed(child);
  const spawnFailure = new Promise<string>((resolve) => child.once("error", (error) => resolve(error.message)));

  const pid = child.pid;
  const identity = pid ? await identityOf(pid) : null;
  if (!pid || !identity || identity.pgid !== pid) {
    child.stdin?.end();
    const reason = await Promise.race([spawnFailure, exited.then(() => "the process group could not be identified")]);
    return emptyCapture(reason, startedAt);
  }

  await writeEntry(options.journalDir, { key: spec.key, label: spec.label, group: identity, started_at: new Date().toISOString() });
  let capture: Capture | null = null;
  try {
    child.stdin?.end("go\n");
    capture = await supervise(child, identity.pgid, exited, closed, spec, options, startedAt, { stdout, stderr });
    return capture;
  } finally {
    // A group whose exit is not confirmed keeps its journal entry, so the next start tries to stop it again.
    if (capture?.groupExit !== "UNCONFIRMED") await removeEntry(options.journalDir, spec.key);
  }
}

async function supervise(
  child: ChildProcess,
  pgid: number,
  exited: Promise<Exit>,
  closed: Promise<void>,
  spec: SupervisedSpec,
  options: SupervisorOptions,
  startedAt: number,
  output: { stdout: Bounded; stderr: Bounded },
): Promise<Capture> {
  let leaderExit: Exit | null = null;
  void exited.then((exit) => {
    leaderExit = exit;
  });
  // The signal may have aborted during the awaits before this point, when no listener was attached yet.
  let stopped: StopCause | null = options.signal?.aborted ? "aborted" : null;
  const onAbort = () => {
    stopped ??= "aborted";
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });
  const deadline = startedAt + spec.timeoutMs;
  let groupExit: GroupExit = "CONFIRMED";
  try {
    for (;;) {
      if (leaderExit !== null) {
        // The provider ended on its own; members that outlive it are part of this run.
        if (groupAlive(pgid)) groupExit = await stopGroup(pgid, { graceMs: options.graceMs });
        break;
      }
      if (stopped === null && options.signal?.aborted) stopped = "aborted";
      if (stopped === null && Date.now() >= deadline) stopped = "timeout";
      if (stopped !== null) {
        groupExit = await stopGroup(pgid, { graceMs: options.graceMs });
        break;
      }
      await delay(POLL_MS);
    }
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
  }
  const final: Exit = groupExit === "CONFIRMED" ? await exited : ((await Promise.race([exited, delay(DRAIN_MS)])) ?? { code: null, signal: null });
  await Promise.race([closed, delay(DRAIN_MS)]);
  const refused = stopped === null && (final.code === GATE_REFUSED || final.code === NOT_FOUND);
  return {
    exitCode: final.code,
    signal: final.signal,
    stdout: output.stdout.text(),
    stderr: output.stderr.text(),
    stdoutTruncated: output.stdout.truncated,
    stderrTruncated: output.stderr.truncated,
    stopped,
    groupExit,
    spawnError: refused && final.code === NOT_FOUND ? `executable not found: ${spec.executable}` : null,
    durationMs: Date.now() - startedAt,
  };
}
