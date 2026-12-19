// Delivering an attempt's end to the server: one `complete`, or a `release` of the run (NG4). Each body goes to the
// outbox (R-4) before it is sent and leaves it on the server's final answer: an acknowledgement, a lost lease
// (LEASE_LOST, ATTEMPT_CLOSED) or another refusal. While the attempt's heartbeat keeps its lease alive, delivery
// retries transient failures until a deadline fixed when delivery starts (the lease's end as known then); without a
// lease window (at startup, or once shutdown is requested) it retries over `retryDelaysMs`. A body still undelivered
// stays in the outbox and is sent again, byte for byte, at the next start (`deliverOutbox`), before leftover leases are
// released. After giving up, the attempt ends and its heartbeat stops, so the server can expire the lease; the replay
// at the next start then gets the stored reply (it was applied after all) or LEASE_LOST, and the entry goes.
import { ApiError, completionBytes, isLeaseLost, MAX_COMPLETION_BYTES, TransportError } from "../services/ginkgo-client/api.ts";
import type { Completion } from "../services/ginkgo-client/decode.ts";
import { redactSecrets } from "../lib/redact.ts";
import { retryTransient } from "../lib/retry.ts";
import { sleep, withJitter } from "../lib/time.ts";
import type { Logger } from "../lib/log.ts";
import { inOutbox, listOutbox, removeOutbox, writeOutbox } from "../services/outbox.ts";
import type { ServerApi, Timings } from "./context.ts";

/** What the pull loop learns: the run was released, so another worker should get the chance to take it. */
export type AttemptEnd = "completed" | "released" | "abandoned";

/** What sending a completion or release needs: usable at startup too, before the pull loop has a full context. */
export interface Sender {
  api: Pick<ServerApi, "complete" | "release">;
  timings: Timings;
  log: Logger;
  /** The outbox folder, `data/outbox/`. */
  outbox: string;
}

/** While the attempt's heartbeat runs: when delivery gives up, and the shutdown signal that cuts it short. */
export interface LeaseWindow {
  /**
   * Fixed when delivery starts (B1): a heartbeat that keeps succeeding must not move it, or a server that answers 5xx
   * to one body would hold the slot and the lease for ever.
   */
  deadline: number;
  /** Once aborted (shutdown), delivery falls back to the bounded retries and leaves the rest to the outbox. */
  stop?: AbortSignal;
}

/** The attempt a release names. */
export interface ReleaseTarget {
  attemptId: string;
  runId: string;
  workflowVersion: string;
  /** R-6 (API 3.5): keep the run held by this worker, because its run folder here holds the run's work. */
  keepHold: boolean;
}

/** How a delivery ended: the server answered for good, or the body stays in the outbox for the next start. */
type Delivered = "answered" | "kept";

const transient = (e: unknown): boolean => e instanceof TransportError;

/** Retry `work` on transport failures: until the lease window closes, or over `retryDelaysMs` without one. */
async function retrying<T>(ctx: Sender, work: () => Promise<T>, window?: LeaseWindow): Promise<T> {
  if (!window) return retryTransient(work, transient, { delaysMs: ctx.timings.retryDelaysMs });
  const delays = ctx.timings.retryDelaysMs;
  for (let attempt = 0; ; attempt++) {
    try {
      return await work();
    } catch (error) {
      if (!transient(error)) throw error;
      if (window.stop?.aborted) return retryTransient(work, transient, { delaysMs: delays });
      const remaining = window.deadline - Date.now();
      if (remaining <= 0) throw error;
      await sleep(Math.min(withJitter(delays[Math.min(attempt, delays.length - 1)] ?? 30_000), remaining), window.stop);
    }
  }
}

async function keep(ctx: Sender, attemptId: string, write: () => Promise<void>): Promise<void> {
  // Without the outbox entry the send still goes ahead; only a crash before the answer could lose it.
  await write().catch((error: unknown) => ctx.log.error("outbox.write_failed", { attempt_id: attemptId, error }));
}

async function settle(ctx: Sender, attemptId: string): Promise<void> {
  await removeOutbox(ctx.outbox, attemptId).catch((error: unknown) => ctx.log.warn("outbox.remove_failed", { attempt_id: attemptId, error }));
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

/** The completion with common token patterns redacted from its failure detail, which the server keeps (R-20). */
function redacted(completion: Completion): Completion {
  if (!completion.failure) return completion;
  return { ...completion, failure: { ...completion.failure, detail: redactSecrets(completion.failure.detail) } };
}

/** Send exactly `body` (written to the outbox first); the server's answer decides whether it leaves the outbox. */
async function deliverCompletion(ctx: Sender, attemptId: string, body: Completion, window?: LeaseWindow): Promise<Delivered | ApiError> {
  await keep(ctx, attemptId, () => writeOutbox(ctx.outbox, { kind: "complete", attempt_id: attemptId, body }));
  try {
    await retrying(ctx, () => ctx.api.complete(attemptId, body), window);
    ctx.log.info("attempt.completed", { attempt_id: attemptId, outcome: body.outcome, cause: body.failure?.cause });
  } catch (error) {
    if (error instanceof TransportError) {
      ctx.log.error("attempt.complete_undelivered", { attempt_id: attemptId, error, outbox: "kept for the next start" });
      return "kept";
    }
    await settle(ctx, attemptId);
    if (isLeaseLost(error)) {
      ctx.log.warn("attempt.lease_lost", { attempt_id: attemptId });
      return "answered";
    }
    if (error instanceof ApiError) return error;
    ctx.log.error("attempt.complete_failed", { attempt_id: attemptId, error });
    return "answered";
  }
  await settle(ctx, attemptId);
  return "answered";
}

/** Deliver a prepared completion; a 400/409/413 refusal is replaced by FAILED/INVALID_OUTPUT with the server's reason. */
async function completeOrExplain(ctx: Sender, attemptId: string, body: Completion, window?: LeaseWindow): Promise<Delivered> {
  const first = await deliverCompletion(ctx, attemptId, body, window);
  if (!(first instanceof ApiError)) return first;
  if (body.failure?.cause === "INVALID_OUTPUT") {
    ctx.log.error("attempt.complete_failed", { attempt_id: attemptId, error: first });
    return "answered";
  }
  ctx.log.warn("attempt.complete_rejected", { attempt_id: attemptId, error: first });
  const fallback: Completion = {
    outcome: "FAILED",
    failure: { cause: "INVALID_OUTPUT", detail: redactSecrets(`the server rejected the result: ${first.message}`).slice(0, 4_000) },
    ...(body.usage ? { usage: body.usage } : {}),
    workflow_version: body.workflow_version,
    result_md: "",
  };
  const second = await deliverCompletion(ctx, attemptId, fallback, window);
  if (second instanceof ApiError) {
    ctx.log.error("attempt.complete_failed", { attempt_id: attemptId, error: second });
    return "answered";
  }
  return second;
}

/** Send `complete`; a 400/409/413 rejection becomes FAILED/INVALID_OUTPUT with the server's reason. */
export async function sendComplete(ctx: Sender, attemptId: string, completion: Completion, window?: LeaseWindow): Promise<void> {
  const body = redacted(completionBytes(completion) > MAX_COMPLETION_BYTES ? oversize(completion) : completion);
  await completeOrExplain(ctx, attemptId, body, window);
}

/**
 * NG4: give the run back to the pool. Should the server refuse the release other than with a lost lease, the attempt
 * is completed FAILED/HARNESS with the same reason, so it does not sit RUNNING until its lease expires. A release the
 * server never received stays in the outbox and is sent again at the next start.
 */
export async function sendRelease(ctx: Sender, target: ReleaseTarget, unredactedReason: string, window?: LeaseWindow): Promise<AttemptEnd> {
  const { attemptId, runId } = target;
  // The reason often carries provider errors (stderr); the server keeps it (R-20).
  const reason = redactSecrets(unredactedReason);
  const keepHold = target.keepHold ? { keep_hold: true as const } : {};
  const entry = { kind: "release" as const, attempt_id: attemptId, run_id: runId, workflow_version: target.workflowVersion, reason, ...keepHold };
  await keep(ctx, attemptId, () => writeOutbox(ctx.outbox, entry));
  try {
    await retrying(ctx, () => ctx.api.release(attemptId, { reason, ...keepHold }), window);
    await settle(ctx, attemptId);
    ctx.log.warn("run.released", { attempt_id: attemptId, run_id: runId, reason });
    return "released";
  } catch (error) {
    if (error instanceof TransportError) {
      ctx.log.error("run.release_undelivered", { attempt_id: attemptId, run_id: runId, error, outbox: "kept for the next start" });
      return "released";
    }
    await settle(ctx, attemptId);
    if (isLeaseLost(error)) {
      ctx.log.warn("attempt.lease_lost", { attempt_id: attemptId });
      return "abandoned";
    }
    ctx.log.error("run.release_failed", { attempt_id: attemptId, run_id: runId, error });
    const why = error instanceof Error ? error.message : String(error);
    const detail = `the run could not be released (${why}): ${reason}`.slice(0, 4_000);
    await sendComplete(
      ctx,
      attemptId,
      { outcome: "FAILED", failure: { cause: "HARNESS", detail }, workflow_version: target.workflowVersion, result_md: "" },
      window,
    );
    return "completed";
  }
}

/**
 * At startup (R-4): send what the outbox still holds, each body exactly as written. Returns the attempts the server
 * answered for (they must not be released as leftovers) and those still undelivered.
 */
export async function deliverOutbox(ctx: Sender): Promise<{ answered: Set<string>; pending: Set<string> }> {
  const answered = new Set<string>();
  const pending = new Set<string>();
  for (const entry of await listOutbox(ctx.outbox, ctx.log)) {
    ctx.log.info("outbox.replay", { attempt_id: entry.attempt_id, kind: entry.kind, written_at: entry.written_at });
    if (entry.kind === "complete") {
      const end = await completeOrExplain(ctx, entry.attempt_id, entry.body);
      (end === "answered" ? answered : pending).add(entry.attempt_id);
      continue;
    }
    const target = { attemptId: entry.attempt_id, runId: entry.run_id, workflowVersion: entry.workflow_version, keepHold: entry.keep_hold === true };
    await sendRelease(ctx, target, entry.reason);
    // A release that is still undelivered left its entry in the outbox.
    ((await inOutbox(ctx.outbox, entry.attempt_id)) ? pending : answered).add(entry.attempt_id);
  }
  return { answered, pending };
}
