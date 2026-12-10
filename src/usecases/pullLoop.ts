// The pull loop (W7): claim only while a slot is free (`worker.concurrencies`); on 204 back off 5 s → 1 min →
// 5 min with jitter, and return to 5 s once work arrives. Attempts run concurrently; on shutdown the loop stops
// claiming and waits for running attempts to stop.
import { ApiError } from "../client/api.ts";
import { sleep, withJitter } from "../lib/time.ts";
import { runAttempt } from "./attempt.ts";
import type { WorkerContext } from "./context.ts";

function untilAborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

export async function pullLoop(ctx: WorkerContext, shutdown: AbortSignal, random: () => number = Math.random): Promise<void> {
  const running = new Map<string, Promise<void>>();
  const stopped = untilAborted(shutdown);
  let idle = 0;
  const backoff = async () => {
    const steps = ctx.timings.idleBackoffMs;
    const wait = steps[Math.min(idle, steps.length - 1)] ?? 5_000;
    idle = Math.min(idle + 1, steps.length - 1);
    await sleep(withJitter(wait, 0.2, random), shutdown);
  };
  while (!shutdown.aborted) {
    const { settings } = ctx.live();
    if (running.size >= settings.worker.concurrencies) {
      await Promise.race([...running.values(), stopped]);
      continue;
    }
    let claim;
    try {
      claim = await ctx.api.claim(settings.worker.mode);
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
    const id = claim.attempt_id;
    running.set(id, runAttempt(ctx, claim, shutdown).finally(() => running.delete(id)));
  }
  await Promise.allSettled(running.values());
}
