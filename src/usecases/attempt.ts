// One claimed attempt from lease to its end (W7, W8, O4, NG4): record the lease locally, heartbeat every 15 s
// (cancel_requested → stop and complete CANCELLED; a 409 such as LEASE_LOST, also after the user released the
// run → abandon silently; no successful heartbeat for the lease minus two intervals → stop and abandon, R-20), run the STEP job, then either send one `complete` within 4 MiB or, when this worker
// cannot do the run or is shutting down, release it (not counted; the run returns to the pool). Delivery
// (delivery.ts) goes through the outbox and retries while the heartbeat keeps the lease alive (R-4).
import { hasLocalWork } from "../services/runFolder.ts";
import { isHeartbeatRefused, isLeaseLost } from "../services/ginkgo-client/api.ts";
import type { Claim, Completion } from "../services/ginkgo-client/decode.ts";
import { AttemptFailure, CancelRequested, LeaseLost, ReleaseRequired, Superseded } from "../domain/failure.ts";
import { recordLease, releaseLease } from "../services/leases.ts";
import type { Logger } from "../lib/log.ts";
import type { ServerApi, Timings, WorkerContext } from "./context.ts";
import { sendComplete, sendRelease, type AttemptEnd, type Sender } from "./delivery.ts";
import { runStepJob } from "./stepJob.ts";

export type { AttemptEnd } from "./delivery.ts";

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

export interface Heartbeat {
  stop(): void;
  /** When the lease would lapse as far as the worker knows: the last successful heartbeat's send plus the lease length. */
  leaseDeadline(): number;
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
  // Timers never keep the process alive on their own: a drain or shutdown exits once the attempts ended.
  const arm = (ms: number) => setTimeout(onFence, ms).unref();
  let fenceTimer = arm(fence);
  let lastOkSentAt = Date.now();
  let stopped = false;
  const beat = async (): Promise<void> => {
    // The server extends the lease when it receives the heartbeat, not before it was sent: count from the send.
    const sentAt = Date.now();
    try {
      const result = await ctx.api.heartbeat(attemptId);
      // A beat still in flight when the heartbeat stopped must not re-arm the fence (S2).
      if (stopped) return;
      lastOkSentAt = Math.max(lastOkSentAt, sentAt);
      clearTimeout(fenceTimer);
      // From the latest successful send, not this beat's own (an older beat can answer last).
      fenceTimer = arm(Math.max(0, lastOkSentAt + fence - Date.now()));
      if (result.cancel_requested) controller.abort(new CancelRequested());
    } catch (error) {
      if (stopped) return;
      if (isHeartbeatRefused(error)) {
        controller.abort(new LeaseLost({ cause: error }));
        return;
      }
      ctx.log.warn("heartbeat.failed", { attempt_id: attemptId, error });
    }
  };
  const timer = setInterval(() => void beat(), ctx.timings.heartbeatMs).unref();
  return {
    stop: () => {
      stopped = true;
      clearInterval(timer);
      clearTimeout(fenceTimer);
    },
    leaseDeadline: () => lastOkSentAt + ctx.timings.leaseMs,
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
    }
    if (settlement.kind === "abandon") {
      const superseded = controller.signal.reason instanceof Superseded;
      ctx.log.warn("attempt.abandoned", { attempt_id: attemptId, reason: superseded ? "superseded by a newer claim of the run" : "lease lost" });
      return "abandoned";
    }
    // R-4: the heartbeat keeps the lease alive while the result is delivered. Delivery retries until the lease's end as
    // known now (fixed, B1), and only over the bounded retries once shutdown is requested (S1); whatever is left
    // undelivered stays in the outbox, the heartbeat stops below, and the next start sends it again.
    const sender: Sender = { api: ctx.api, timings: ctx.timings, log: ctx.log, outbox: ctx.paths.outbox };
    const deadline = Math.min(heartbeat.leaseDeadline(), Date.now() + ctx.timings.leaseMs);
    const window = shutdown.aborted ? undefined : { deadline, stop: shutdown };
    if (settlement.kind === "release") {
      const keepHold = await hasLocalWork(ctx.paths.runs, claim.run.run_id).catch(() => false);
      const target = { attemptId, runId: claim.run.run_id, workflowVersion: claim.run.workflow_version, keepHold };
      return await sendRelease(sender, target, settlement.reason, window);
    }
    await sendComplete(sender, attemptId, { ...settlement.result, workflow_version: claim.run.workflow_version }, window);
    return "completed";
  } catch (error) {
    ctx.log.error("attempt.failed", { attempt_id: attemptId, error });
    return "completed";
  } finally {
    heartbeat.stop();
    shutdown.removeEventListener("abort", onShutdown);
    supersede?.removeEventListener("abort", onSupersede);
    await releaseLease(ctx.paths.leases, attemptId).catch(() => undefined);
  }
}
