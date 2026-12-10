import { afterEach, describe, expect, it, vi } from "vitest";
import type { Claim } from "../src/client/decode.ts";
import { silentLogger } from "../src/lib/log.ts";
import { DEFAULT_TIMINGS, type WorkerContext } from "../src/usecases/context.ts";

vi.mock("../src/usecases/attempt.ts", () => ({
  runAttempt: () => new Promise<void>((resolve) => setTimeout(resolve, 50)),
}));

const { pullLoop } = await import("../src/usecases/pullLoop.ts");

afterEach(() => vi.restoreAllMocks());

function claimFor(id: string): Claim {
  return { attempt_id: id } as unknown as Claim;
}

describe("pull loop (W7)", () => {
  it("claims again right after an attempt finishes instead of sleeping out the idle backoff", async () => {
    // First claim returns work, then the server has nothing (204) until that attempt finishes, which in a real
    // run makes its dependents READY. With a 60 s backoff, the second claim must still come within a second.
    const answers: (Claim | null)[] = [claimFor("a1"), null, claimFor("a2")];
    const claimedAt: number[] = [];
    const started = Date.now();
    const shutdown = new AbortController();
    const ctx = {
      api: {
        claim: async () => {
          claimedAt.push(Date.now() - started);
          const next = answers.shift() ?? null;
          if (answers.length === 0 && next !== null) setTimeout(() => shutdown.abort(), 100);
          return next;
        },
      },
      live: () => ({ settings: { worker: { concurrencies: 2, mode: "share" } }, providers: [] }),
      timings: { ...DEFAULT_TIMINGS, idleBackoffMs: [60_000] },
      log: silentLogger,
    } as unknown as WorkerContext;
    await pullLoop(ctx, shutdown.signal, () => 0.5);
    expect(claimedAt.length).toBeGreaterThanOrEqual(3);
    expect(claimedAt[2]).toBeLessThan(1_000);
  });
});
