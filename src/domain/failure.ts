// A failure that ends an attempt with outcome FAILED and a contract failure cause (operations.md §Thất bại).

export const FAILURE_CAUSES = ["PROVIDER", "INVALID_OUTPUT", "TIMEOUT", "GIT", "HARNESS", "NO_ACCESS", "START_COMMIT_MISSING", "INTEGRATION_DIVERGED"] as const;
export type FailureCauseName = (typeof FAILURE_CAUSES)[number];

/** Detail sent to the server is bounded by the contract (65536); keep it readable for attempts.md. */
export const MAX_DETAIL = 8_000;

export class AttemptFailure extends Error {
  readonly failureCause: FailureCauseName;
  readonly detail: string;

  constructor(failureCause: FailureCauseName, detail: string, options?: { cause?: unknown }) {
    super(`${failureCause}: ${detail}`, options);
    this.name = "AttemptFailure";
    this.failureCause = failureCause;
    this.detail = detail.length > MAX_DETAIL ? `${detail.slice(0, MAX_DETAIL)}…` : detail;
  }
}

/** The lease is gone: abandon the attempt without completing it (W8). */
export class LeaseLost extends Error {
  constructor(options?: { cause?: unknown }) {
    super("lease lost", options);
    this.name = "LeaseLost";
  }
}

/** The run asked to stop (cancel_requested): stop the provider and complete CANCELLED. */
export class CancelRequested extends Error {
  constructor() {
    super("cancel requested");
    this.name = "CancelRequested";
  }
}
