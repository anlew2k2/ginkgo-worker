// A failure that ends an attempt with outcome FAILED and a contract failure cause (operations.md §Thất bại).

/** BLOCKED (NG11): the agent concluded the step cannot be done; the server fails the run without a retry. */
export const FAILURE_CAUSES = ["PROVIDER", "INVALID_OUTPUT", "TIMEOUT", "HARNESS", "BLOCKED"] as const;
export type FailureCauseName = (typeof FAILURE_CAUSES)[number];

/** Detail sent to the server is bounded by the contract (65536); keep it readable for attempts.md. */
export const MAX_DETAIL = 8_000;

/** Usage an attempt spent before it failed, reported with the failure so failed work is still counted (API 3.3). */
export interface SpentUsage {
  provider: string;
  model: string | null;
  input_tokens: number;
  output_tokens: number;
  cached_tokens: number;
  cache_write_tokens?: number;
  cost_usd?: number;
  invocations?: number;
}

export class AttemptFailure extends Error {
  readonly failureCause: FailureCauseName;
  readonly detail: string;
  readonly usage: SpentUsage | null;

  constructor(failureCause: FailureCauseName, detail: string, options?: { cause?: unknown; usage?: SpentUsage | null }) {
    super(`${failureCause}: ${detail}`, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = "AttemptFailure";
    this.failureCause = failureCause;
    this.usage = options?.usage ?? null;
    this.detail = detail.length > MAX_DETAIL ? `${detail.slice(0, MAX_DETAIL)}…` : detail;
  }
}

/** `reason` of POST /attempts/{id}/release is 1..2000 characters. */
export const MAX_RELEASE_REASON = 2_000;

/**
 * NG4: this worker cannot do the run (no configured provider can run, or the workflow or inputs cannot be loaded
 * because of a local problem). The attempt is released, not completed: it does not count, and the run returns to
 * the pool for another worker.
 */
export class ReleaseRequired extends Error {
  readonly reason: string;

  constructor(reason: string, options?: { cause?: unknown }) {
    super(`release: ${reason}`, options);
    this.name = "ReleaseRequired";
    this.reason = reason.length > MAX_RELEASE_REASON ? `${reason.slice(0, MAX_RELEASE_REASON - 1)}…` : reason;
  }
}

/** The lease is gone: abandon the attempt without completing it (W8). */
export class LeaseLost extends Error {
  constructor(options?: { cause?: unknown }) {
    super("lease lost", options);
    this.name = "LeaseLost";
  }
}

/**
 * This worker claimed the same run again while this attempt still ran (for example the user released the run and
 * it came straight back): the older attempt is stopped and abandoned like a lost lease, before the new one starts.
 */
export class Superseded extends LeaseLost {
  constructor() {
    super();
    this.name = "Superseded";
  }
}

/** The run asked to stop (cancel_requested): stop the provider and complete CANCELLED. */
export class CancelRequested extends Error {
  constructor() {
    super("cancel requested");
    this.name = "CancelRequested";
  }
}
