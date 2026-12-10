// Retry with backoff for transient failures (K25): network errors, server 5xx, Git transport hiccups.
import { sleep, withJitter } from "./time.ts";

export interface RetryPolicy {
  /** Waits between tries; one more try than delays. */
  delaysMs: readonly number[];
  signal?: AbortSignal;
}

export async function retryTransient<T>(work: () => Promise<T>, isTransient: (error: unknown) => boolean, policy: RetryPolicy): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await work();
    } catch (error) {
      const wait = policy.delaysMs[attempt];
      if (wait === undefined || !isTransient(error) || policy.signal?.aborted) throw error;
      await sleep(withJitter(wait), policy.signal);
      // An abort during the wait ends the retries; it must not trigger one more try (a push after a cancel).
      if (policy.signal?.aborted) throw error;
    }
  }
}
