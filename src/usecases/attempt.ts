// One claimed attempt from lease to its end (W7, W8, O4, NG4): record the lease locally, heartbeat every 15 s
// (cancel_requested → stop and complete CANCELLED; a 409 such as LEASE_LOST, also after the user released the
// run → abandon silently; no successful heartbeat for the lease minus two intervals → stop and abandon, R-20), run the STEP job, then either send one `complete` within 4 MiB or, when this worker
// cannot do the run or is shutting down, release it (not counted; the run returns to the pool). A complete the server rejects with 400/409 is replaced by FAILED/INVALID_OUTPUT
// carrying the server's reason (protocol.md §8).
import { ApiError, completionBytes, isHeartbeatRefused, isLeaseLost, MAX_COMPLETION_BYTES, TransportError } from "../services/ginkgo-client/api.ts";
import type { Claim, Completion } from "../services/ginkgo-client/decode.ts";
import { AttemptFailure, CancelRequested, LeaseLost, ReleaseRequired, Superseded } from "../domain/failure.ts";
import { redactSecrets } from "../lib/redact.ts";
import { retryTransient } from "../lib/retry.ts";
import { recordLease, releaseLease } from "../services/leases.ts";
import type { Logger } from "../lib/log.ts";
import type { ServerApi, Timings, WorkerContext } from "./context.ts";
import { runStepJob } from "./stepJob.ts";

/** The worker is stopping (SIGINT/SIGTERM): stop the provider and release the run, so the step loses no attempt. */
export class ShutdownRequested extends Error {
  constructor() {
    super("worker is shutting down");
    this.name = "ShutdownRequested";
  }
}

export interface AttemptHandle {
  attemptId: string;
  /** Aborted with LeaseLost, CancelRequested or ShutdownRequested. */
  signal: AbortSignal;
}

/** The parts of a Completion a job decides; `workflow_version` is added here. */
export type JobResult = Omit<Completion, "workflow_version">;

/** How an attempt ends: one `complete`, a release of the run (NG4), or nothing because the lease is gone. */
export type Settlement = { kind: "complete"; result: JobResult } | { kind: "release"; reason: string } | { kind: "abandon" };

/** What the pull loop learns: the run was released, so another worker should get the chance to take it. */
export type AttemptEnd = "completed" | "released" | "abandoned";

export interface Heartbeat {
  stop(): void;
}

/**
 * How long heartbeats may fail before the provider is stopped (R-20): two heartbeat intervals short of the lease, so
 * a stale agent is stopped before the server could hand the step to another worker (I4). At least one interval.
 */
export function fenceMs(timings: Pick<Timings, "leaseMs" | "heartbeatMs">): number {
  return Math.max(timings.leaseMs - 2 * timings.heartbeatMs, timings.heartbeatMs);
}

export function startHeartbeat(
  ctx: { api: Pick<ServerApi, "heartbeat">; timings: Timings; log: Logger },
  attemptId: string,
  controller: AbortController,
): Heartbeat {
  const fence = fenceMs(ctx.timings);
  const onFence = () => {
    ctx.log.warn("heartbeat.fenced", { attempt_id: attemptId, reason: `no heartbeat succeeded for ${fence} ms; stopping before the lease can lapse` });
    controller.abort(new LeaseLost());
  };
  let fenceTimer = setTimeout(onFence, fence);
  const beat = async (): Promise<void> => {
    // The server extends the lease when it receives the heartbeat, not before it was sent: count from the send.
    const sentAt = Date.now();
    try {
      const result = await ctx.api.heartbeat(attemptId);
      clearTimeout(fenceTimer);
      fenceTimer = setTimeout(onFence, Math.max(0, sentAt + fence - Date.now()));
      if (result.cancel_requested) controller.abort(new CancelRequested());
    } catch (error) {
      if (isHeartbeatRefused(error)) {
        controller.abort(new LeaseLost({ cause: error }));
        return;
      }
      ctx.log.warn("heartbeat.failed", { attempt_id: attemptId, error });
    }
  };
  const timer = setInterval(() => void beat(), ctx.timings.heartbeatMs);
  return {
    stop: () => {
      clearInterval(timer);
      clearTimeout(fenceTimer);
    },
  };
}

export const SHUTDOWN_REASON = "the worker is shutting down";

/** How a job that threw ends. A stop request (cancel, shutdown, lost lease) wins over the error it caused. */
export function settlementForError(error: unknown, signal: AbortSignal): Settlement {
  const stop = signal.aborted && (signal.reason instanceof CancelRequested || signal.reason instanceof ShutdownRequested || signal.reason instanceof LeaseLost);
  const reason: unknown = stop ? signal.reason : error;
  if (reason instanceof LeaseLost || isLeaseLost(reason)) return { kind: "abandon" };
  if (reason instanceof CancelRequested) return { kind: "complete", result: { outcome: "CANCELLED", result_md: "" } };
  // A graceful stop costs the step no attempt: the run goes back to the pool (FAILED/HARNESS only if that fails).
  if (reason instanceof ShutdownRequested) return { kind: "release", reason: SHUTDOWN_REASON };
  if (reason instanceof ReleaseRequired) return { kind: "release", reason: reason.reason };
  if (reason instanceof AttemptFailure)
    return {
      kind: "complete",
      result: {
        outcome: "FAILED",
        failure: { cause: reason.failureCause, detail: reason.detail },
        result_md: "",
        ...(reason.usage ? { usage: reason.usage } : {}),
      },
    };
  const message = reason instanceof Error ? `${reason.name}: ${reason.message}` : String(reason);
  return { kind: "complete", result: { outcome: "FAILED", failure: { cause: "HARNESS", detail: `worker error: ${message}`.slice(0, 4_000) }, result_md: "" } };
}

function oversize(result: Completion): Completion {
  const bytes = completionBytes(result);
  return {
    outcome: "FAILED",
    failure: {
      cause: "INVALID_OUTPUT",
      detail: `the result is ${bytes} bytes, over the 4 MiB limit of complete; keep result.md short (aim under 64 KiB) and point to files, commits or links for large output`,
    },
    ...(result.usage ? { usage: result.usage } : {}),
    workflow_version: result.workflow_version,
    result_md: "",
  };
}

/** What sending a completion or release needs: usable at startup too, before the pull loop has a full context. */
export interface Sender {
  api: Pick<ServerApi, "complete" | "release">;
  timings: Timings;
  log: Logger;
}

/** The attempt a release names. */
export interface ReleaseTarget {
  attemptId: string;
  runId: string;
  workflowVersion: string;
}

async function send(ctx: Sender, attemptId: string, body: Completion): Promise<void> {
  await retryTransient(
    () => ctx.api.complete(attemptId, body),
    (e) => e instanceof TransportError,
    { delaysMs: ctx.timings.retryDelaysMs },
  );
}

/** The completion with common token patterns redacted from its failure detail, which the server keeps (R-20). */
function redacted(completion: Completion): Completion {
  if (!completion.failure) return completion;
  return { ...completion, failure: { ...completion.failure, detail: redactSecrets(completion.failure.detail) } };
}

/** Send `complete`; a 400/409/413 rejection becomes FAILED/INVALID_OUTPUT with the server's reason. */
export async function sendComplete(ctx: Sender, attemptId: string, completion: Completion): Promise<void> {
  const body = redacted(completionBytes(completion) > MAX_COMPLETION_BYTES ? oversize(completion) : completion);
  try {
    await send(ctx, attemptId, body);
    ctx.log.info("attempt.completed", { attempt_id: attemptId, outcome: body.outcome, cause: body.failure?.cause });
  } catch (error) {
    if (isLeaseLost(error)) {
      ctx.log.warn("attempt.lease_lost", { attempt_id: attemptId });
      return;
    }
    if (!(error instanceof ApiError) || body.failure?.cause === "INVALID_OUTPUT") {
      ctx.log.error("attempt.complete_failed", { attempt_id: attemptId, error });
      return;
    }
    ctx.log.warn("attempt.complete_rejected", { attempt_id: attemptId, error });
    const fallback: Completion = {
      outcome: "FAILED",
      failure: { cause: "INVALID_OUTPUT", detail: redactSecrets(`the server rejected the result: ${error.message}`).slice(0, 4_000) },
      ...(body.usage ? { usage: body.usage } : {}),
      workflow_version: body.workflow_version,
      result_md: "",
    };
    await send(ctx, attemptId, fallback).catch((second: unknown) => ctx.log.error("attempt.complete_failed", { attempt_id: attemptId, error: second }));
  }
}

/**
 * NG4: give the run back to the pool. Should the release call itself fail (refused, or the server unreachable after
 * retries) other than with a lost lease, the attempt is completed FAILED/HARNESS with the same reason, so it does
 * not sit RUNNING until its lease expires.
 */
export async function sendRelease(ctx: Sender, target: ReleaseTarget, unredactedReason: string): Promise<AttemptEnd> {
  const { attemptId, runId } = target;
  // The reason often carries provider errors (stderr); the server keeps it (R-20).
  const reason = redactSecrets(unredactedReason);
  try {
    await retryTransient(
      () => ctx.api.release(attemptId, { reason }),
      (e) => e instanceof TransportError,
      { delaysMs: ctx.timings.retryDelaysMs },
    );
    ctx.log.warn("run.released", { attempt_id: attemptId, run_id: runId, reason });
    return "released";
  } catch (error) {
    if (isLeaseLost(error)) {
      ctx.log.warn("attempt.lease_lost", { attempt_id: attemptId });
      return "abandoned";
    }
    ctx.log.error("run.release_failed", { attempt_id: attemptId, run_id: runId, error });
    const why = error instanceof Error ? error.message : String(error);
    const detail = `the run could not be released (${why}): ${reason}`.slice(0, 4_000);
    await sendComplete(ctx, attemptId, {
      outcome: "FAILED",
      failure: { cause: "HARNESS", detail },
      workflow_version: target.workflowVersion,
      result_md: "",
    });
    return "completed";
  }
}

/**
 * Run one claimed attempt to its end. Never throws. Aborting `supersede` stops the provider and abandons the attempt
 * (a newer claim of the same run replaces it); the returned promise resolves once the provider has exited.
 */
export async function runAttempt(ctx: WorkerContext, claim: Claim, shutdown: AbortSignal, supersede?: AbortSignal): Promise<AttemptEnd> {
  const attemptId = claim.attempt_id;
  const controller = new AbortController();
  const onShutdown = () => controller.abort(new ShutdownRequested());
  const onSupersede = () => controller.abort(new Superseded());
  shutdown.addEventListener("abort", onShutdown, { once: true });
  supersede?.addEventListener("abort", onSupersede, { once: true });
  // A stop that came before this attempt started (for example while an older attempt was being superseded) has
  // already fired its event: apply it now, so the job stops at once instead of running its agent to the end.
  if (shutdown.aborted) onShutdown();
  else if (supersede?.aborted) onSupersede();
  const heartbeat = startHeartbeat(ctx, attemptId, controller);
  const handle: AttemptHandle = { attemptId, signal: controller.signal };
  ctx.log.info("attempt.claimed", { attempt_id: attemptId, step_id: claim.step.step_id, run_id: claim.run.run_id });
  try {
    await recordLease(ctx.paths.leases, {
      attempt_id: attemptId,
      run_id: claim.run.run_id,
      step_id: claim.step.step_id,
      workflow_version: claim.run.workflow_version,
      claimed_at: new Date().toISOString(),
    });
    let settlement: Settlement;
    try {
      settlement = { kind: "complete", result: await runStepJob(ctx, claim, handle) };
      // A job that finished keeps its result even if a cancel arrived meanwhile (the server records it); only a
      // lost lease makes it unsendable.
      if (controller.signal.aborted && controller.signal.reason instanceof LeaseLost) settlement = { kind: "abandon" };
    } catch (error) {
      settlement = settlementForError(error, controller.signal);
    } finally {
      heartbeat.stop();
    }
    if (settlement.kind === "release")
      return await sendRelease(ctx, { attemptId, runId: claim.run.run_id, workflowVersion: claim.run.workflow_version }, settlement.reason);
    if (settlement.kind === "abandon") {
      const superseded = controller.signal.reason instanceof Superseded;
      ctx.log.warn("attempt.abandoned", { attempt_id: attemptId, reason: superseded ? "superseded by a newer claim of the run" : "lease lost" });
      return "abandoned";
    }
    await sendComplete(ctx, attemptId, { ...settlement.result, workflow_version: claim.run.workflow_version });
    return "completed";
  } catch (error) {
    ctx.log.error("attempt.failed", { attempt_id: attemptId, error });
    return "completed";
  } finally {
    shutdown.removeEventListener("abort", onShutdown);
    supersede?.removeEventListener("abort", onSupersede);
    await releaseLease(ctx.paths.leases, attemptId).catch(() => undefined);
  }
}
