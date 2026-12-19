// The pull loop (W7, NG8): up to `worker.max_agents` attempts run at once, each of a different run. settings.yaml is
// the only limit (the server sets none) and the server keeps a run to one step at a time. The loop claims only while
// a slot is free. On 204 it backs off 5 s → 15 s → 30 s with jitter; a finished attempt usually
// makes new work READY, so it resets the backoff and wakes an idle wait at once. A release (NG4) means this worker
// cannot run agents (or has a local problem it cannot fix), and the server may hand the released run straight
// back, so claims pause entirely until a health check passes: after 1, 5 and 15 minutes, then every 15 minutes.
// While every usable provider cools down after a quota answer (also one restored after a restart), the loop claims
// nothing and sleeps until the earliest reset.
// A running attempt keeps going meanwhile. A claim of a run that still has a local attempt supersedes it. On
// shutdown the loop stops claiming and waits for its attempts to be released. On drain (`ginkgo-worker drain`) it
// stops claiming and lets its attempts finish normally, so an upgrade does not throw away the steps in progress.
import { ApiError } from "../services/ginkgo-client/api.ts";
import type { Claim } from "../services/ginkgo-client/decode.ts";
import { sleep, withJitter } from "../lib/time.ts";
import { runAttempt } from "./attempt.ts";
import type { WorkerContext } from "./context.ts";

function noop(): void {}

function untilAborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

/** Pause claiming after a release until the worker is healthy again (or shutdown). */
async function pauseUntilHealthy(ctx: WorkerContext, shutdown: AbortSignal): Promise<void> {
  const waits = ctx.timings.releaseRecheckMs;
  ctx.log.warn("worker.claims_paused", { reason: "a run was released because this worker cannot run it; claims resume after a health check passes" });
  for (let check = 0; !shutdown.aborted; check++) {
    // While every provider is out of use until a reset it named, no health check can pass before that reset.
    const names = ctx.live().providers.map((p) => p.name);
    const cooling = ctx.cooldowns?.allCoolingUntil(names) ?? null;
    const wait = Math.max(waits[Math.min(check, waits.length - 1)] ?? 900_000, cooling === null ? 0 : cooling - Date.now());
    ctx.log.info("worker.health_check_scheduled", { in_ms: wait, check: check + 1 });
    await sleep(wait, shutdown);
    if (shutdown.aborted) return;
    try {
      await ctx.checkHealth();
      ctx.log.info("worker.claims_resumed", { check: check + 1 });
      return;
    } catch (error) {
      ctx.log.warn("worker.health_check_failed", { check: check + 1, error });
    }
  }
}

interface RunningAttempt {
  attemptId: string;
  runId: string;
  /** Aborted when a newer claim of the same run supersedes this attempt. */
  supersede: AbortController;
  done: Promise<void>;
}

export async function pullLoop(
  ctx: WorkerContext,
  shutdown: AbortSignal,
  random: () => number = Math.random,
  drain: AbortSignal = new AbortController().signal,
): Promise<void> {
  const running = new Map<string, RunningAttempt>();
  const stopped = Promise.race([untilAborted(shutdown), untilAborted(drain)]);
  /** Set while claims are paused after a release (held in an object: callbacks change it). */
  const pause: { until: Promise<void> | null } = { until: null };
  let idle = 0;
  let wake: () => void = noop;
  const backoff = async () => {
    const steps = ctx.timings.idleBackoffMs;
    const wait = steps[Math.min(idle, steps.length - 1)] ?? 5_000;
    idle = Math.min(idle + 1, steps.length - 1);
    const woken = new Promise<void>((resolve) => {
      wake = resolve;
    });
    await Promise.race([sleep(withJitter(wait, 0.2, random), shutdown), woken, stopped]);
    wake = noop;
  };
  const startPause = () => {
    pause.until ??= pauseUntilHealthy(ctx, shutdown).finally(() => {
      pause.until = null;
    });
  };
  const run = async (claim: Claim, supersede: AbortSignal) => {
    const end = await runAttempt(ctx, claim, shutdown, supersede);
    running.delete(claim.attempt_id);
    // A release at shutdown is not a health problem; any other release pauses claims.
    if (end === "released" && !shutdown.aborted) startPause();
    else idle = 0;
    wake();
  };
  /**
   * NG8 × NG4: a claim of a run this worker still runs an attempt of (the user released the run and it came straight
   * back) supersedes that attempt: stop its provider and wait until it exited, so two agents never share a run folder.
   */
  const supersedeOlder = async (claim: Claim) => {
    for (const older of running.values()) {
      if (older.runId !== claim.run.run_id) continue;
      ctx.log.warn("attempt.superseded", { attempt_id: older.attemptId, by_attempt_id: claim.attempt_id, run_id: claim.run.run_id });
      older.supersede.abort();
      await older.done;
    }
  };
  while (!shutdown.aborted && !drain.aborted) {
    if (pause.until !== null) {
      await Promise.race([pause.until, stopped]);
      continue;
    }
    // R-2: a claim while every provider is out of use until a reset would only be released again.
    const cooling = ctx.cooldowns?.allCoolingUntil(ctx.live().providers.map((p) => p.name)) ?? null;
    if (cooling !== null) {
      ctx.log.info("worker.claims_held", { reason: "every configured provider is cooling down", until: new Date(cooling).toISOString() });
      await Promise.race([sleep(cooling - Date.now(), shutdown), stopped]);
      continue;
    }
    if (running.size >= ctx.live().settings.worker.max_agents) {
      await Promise.race([...[...running.values()].map((r) => r.done), stopped]);
      continue;
    }
    let claim;
    try {
      claim = await ctx.api.claim(ctx.live().settings.worker.mode);
    } catch (error) {
      ctx.log[error instanceof ApiError ? "error" : "warn"]("claim.failed", { error });
      await backoff();
      continue;
    }
    if (claim === null) {
      await backoff();
      continue;
    }
    idle = 0;
    await supersedeOlder(claim);
    const supersede = new AbortController();
    running.set(claim.attempt_id, { attemptId: claim.attempt_id, runId: claim.run.run_id, supersede, done: run(claim, supersede.signal) });
  }
  await Promise.allSettled([...running.values()].map((r) => r.done));
}
