// One claimed attempt from lease to `complete` (W7, W8, O4): record the lease locally, heartbeat every 60 s
// (cancel_requested → stop and complete CANCELLED; LEASE_LOST → abandon silently), run the STEP or MERGE job,
// then send one `complete` within 4 MiB. A complete the server rejects with 400/409 is replaced by
// FAILED/INVALID_OUTPUT carrying the server's reason (protocol.md §8).
import { ApiError, completionBytes, isLeaseLost, MAX_COMPLETION_BYTES, TransportError } from "../client/api.ts";
import type { Claim, Completion } from "../client/decode.ts";
import { AttemptFailure, CancelRequested, LeaseLost } from "../domain/failure.ts";
import { retryTransient } from "../lib/retry.ts";
import { recordLease, releaseLease } from "../services/leases.ts";
import type { Logger } from "../lib/log.ts";
import type { ServerApi, Timings, WorkerContext } from "./context.ts";
import { runMergeAttempt } from "./mergeAttempt.ts";
import { runStepJob } from "./stepJob.ts";

/** The worker is stopping (SIGINT/SIGTERM): stop the provider and complete FAILED/HARNESS. */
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
  /** Heartbeat now (before a push); throws LeaseLost or CancelRequested. */
  heartbeatNow(): Promise<void>;
}

/** The parts of a Completion a job decides; `workflow_version` is added here. */
export type JobResult = Omit<Completion, "workflow_version">;

export interface Heartbeat {
  stop(): void;
  /** A confirmed heartbeat right now (G5: before a push); throws on any failure. */
  now(): Promise<void>;
}

export function startHeartbeat(
  ctx: { api: Pick<ServerApi, "heartbeat">; timings: Timings; log: Logger },
  attemptId: string,
  controller: AbortController,
): Heartbeat {
  let lastOk = Date.now();
  const beat = async (): Promise<void> => {
    try {
      const result = await ctx.api.heartbeat(attemptId);
      lastOk = Date.now();
      if (result.cancel_requested) controller.abort(new CancelRequested());
    } catch (error) {
      if (isLeaseLost(error)) {
        controller.abort(new LeaseLost({ cause: error }));
        return;
      }
      ctx.log.warn("heartbeat.failed", { attempt_id: attemptId, error });
      if (Date.now() - lastOk >= ctx.timings.leaseMs) controller.abort(new LeaseLost({ cause: error }));
    }
  };
  const timer = setInterval(() => void beat(), ctx.timings.heartbeatMs);
  return {
    stop: () => clearInterval(timer),
    async now() {
      if (controller.signal.aborted) throw controller.signal.reason;
      let result;
      try {
        result = await retryTransient(
          () => ctx.api.heartbeat(attemptId),
          (e) => e instanceof TransportError,
          { delaysMs: ctx.timings.retryDelaysMs, signal: controller.signal },
        );
      } catch (error) {
        if (isLeaseLost(error)) {
          const lost = new LeaseLost({ cause: error });
          controller.abort(lost);
          throw lost;
        }
        throw new AttemptFailure("HARNESS", `the lease could not be confirmed before pushing: ${error instanceof Error ? error.message : String(error)}`, {
          cause: error,
        });
      }
      lastOk = Date.now();
      if (result.cancel_requested) {
        const cancel = new CancelRequested();
        controller.abort(cancel);
        throw cancel;
      }
    },
  };
}

/** The completion for a job that threw. A stop request (cancel, shutdown, lost lease) wins over the error it caused. */
export function completionForError(error: unknown, signal: AbortSignal): JobResult | null {
  const stop = signal.aborted && (signal.reason instanceof CancelRequested || signal.reason instanceof ShutdownRequested || signal.reason instanceof LeaseLost);
  const reason: unknown = stop ? signal.reason : error;
  if (reason instanceof LeaseLost || isLeaseLost(reason)) return null;
  if (reason instanceof CancelRequested) return { outcome: "CANCELLED", result_md: "" };
  if (reason instanceof ShutdownRequested)
    return { outcome: "FAILED", failure: { cause: "HARNESS", detail: "the worker was stopped while the attempt ran" }, result_md: "" };
  if (reason instanceof AttemptFailure) return { outcome: "FAILED", failure: { cause: reason.failureCause, detail: reason.detail }, result_md: "" };
  const message = reason instanceof Error ? `${reason.name}: ${reason.message}` : String(reason);
  return { outcome: "FAILED", failure: { cause: "HARNESS", detail: `worker error: ${message}`.slice(0, 4_000) }, result_md: "" };
}

function oversize(result: Completion): Completion {
  const bytes = completionBytes(result);
  return {
    outcome: "FAILED",
    failure: {
      cause: "INVALID_OUTPUT",
      detail: `the result is ${bytes} bytes, over the 4 MiB limit of complete; keep result.md short (aim under 64 KiB) and point to commits, branches or links for large output`,
    },
    ...(result.usage ? { usage: result.usage } : {}),
    workflow_version: result.workflow_version,
    result_md: "",
  };
}

async function send(ctx: WorkerContext, attemptId: string, body: Completion): Promise<void> {
  await retryTransient(
    () => ctx.api.complete(attemptId, body),
    (e) => e instanceof TransportError,
    { delaysMs: ctx.timings.retryDelaysMs },
  );
}

/** Send `complete`; a 400/409/413 rejection becomes FAILED/INVALID_OUTPUT with the server's reason. */
export async function sendComplete(ctx: WorkerContext, attemptId: string, completion: Completion): Promise<void> {
  const body = completionBytes(completion) > MAX_COMPLETION_BYTES ? oversize(completion) : completion;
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
      failure: { cause: "INVALID_OUTPUT", detail: `the server rejected the result: ${error.message}`.slice(0, 4_000) },
      ...(body.usage ? { usage: body.usage } : {}),
      workflow_version: body.workflow_version,
      result_md: "",
    };
    await send(ctx, attemptId, fallback).catch((second: unknown) => ctx.log.error("attempt.complete_failed", { attempt_id: attemptId, error: second }));
  }
}

/** Run one claimed attempt to completion. Never throws. */
export async function runAttempt(ctx: WorkerContext, claim: Claim, shutdown: AbortSignal): Promise<void> {
  const attemptId = claim.attempt_id;
  const controller = new AbortController();
  const onShutdown = () => controller.abort(new ShutdownRequested());
  shutdown.addEventListener("abort", onShutdown, { once: true });
  const heartbeat = startHeartbeat(ctx, attemptId, controller);
  const handle: AttemptHandle = { attemptId, signal: controller.signal, heartbeatNow: () => heartbeat.now() };
  ctx.log.info("attempt.claimed", { attempt_id: attemptId, kind: claim.kind, step_id: claim.step?.step_id, run_id: claim.run.run_id });
  try {
    await recordLease(ctx.paths.leases, {
      attempt_id: attemptId,
      kind: claim.kind,
      step_id: claim.step?.step_id ?? null,
      workflow_version: claim.run.workflow_version,
      claimed_at: new Date().toISOString(),
    });
    let result: JobResult | null;
    try {
      result = claim.kind === "STEP" ? await runStepJob(ctx, claim, handle) : await runMergeAttempt(ctx, claim, handle);
      // A job that finished keeps its result even if a cancel arrived meanwhile (the server records it); only a
      // lost lease makes it unsendable.
      if (controller.signal.aborted && controller.signal.reason instanceof LeaseLost) result = null;
    } catch (error) {
      result = completionForError(error, controller.signal);
    } finally {
      heartbeat.stop();
    }
    if (result === null) ctx.log.warn("attempt.abandoned", { attempt_id: attemptId, reason: "lease lost" });
    else await sendComplete(ctx, attemptId, { ...result, workflow_version: claim.run.workflow_version });
  } catch (error) {
    ctx.log.error("attempt.failed", { attempt_id: attemptId, error });
  } finally {
    shutdown.removeEventListener("abort", onShutdown);
    await releaseLease(ctx.paths.leases, attemptId).catch(() => undefined);
  }
}
