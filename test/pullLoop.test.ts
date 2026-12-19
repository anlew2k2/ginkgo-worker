import { afterEach, describe, expect, it, vi } from "vitest";
import type { Claim } from "../src/services/ginkgo-client/decode.ts";
import { Cooldowns } from "../src/domain/cooldown.ts";
import { silentLogger } from "../src/lib/log.ts";
import { DEFAULT_TIMINGS, type WorkerContext } from "../src/usecases/context.ts";

const attempts = vi.hoisted(() => ({ ends: [] as string[], running: 0, maxRunning: 0 }));
vi.mock("../src/usecases/attempt.ts", () => ({
  runAttempt: async () => {
    attempts.maxRunning = Math.max(attempts.maxRunning, ++attempts.running);
    await new Promise((resolve) => setTimeout(resolve, 50));
    attempts.running--;
    return attempts.ends.shift() ?? "completed";
  },
}));

const { pullLoop } = await import("../src/usecases/pullLoop.ts");

afterEach(() => vi.restoreAllMocks());

function claimFor(id: string, runId = `run-of-${id}`): Claim {
  return { attempt_id: id, run: { run_id: runId } } as unknown as Claim;
}

describe("pull loop (W7, NG8)", () => {
  it("claims again right after an attempt finishes instead of sleeping out the idle backoff", async () => {
    // A finished attempt usually makes the run's next step READY. With a 60 s backoff, the claim after it must
    // still come at once; the 204 that follows ends the test.
    const answers: (Claim | null)[] = [claimFor("a1"), claimFor("a2"), null];
    const claimedAt: number[] = [];
    const started = Date.now();
    const shutdown = new AbortController();
    const ctx = {
      api: {
        claim: async () => {
          claimedAt.push(Date.now() - started);
          const next = answers.shift() ?? null;
          if (next === null) shutdown.abort();
          return next;
        },
      },
      live: () => ({ settings: { worker: { mode: "share", max_agents: 1 } }, providers: [] }),
      timings: { ...DEFAULT_TIMINGS, idleBackoffMs: [60_000] },
      log: silentLogger,
    } as unknown as WorkerContext;
    await pullLoop(ctx, shutdown.signal, () => 0.5);
    expect(claimedAt.length).toBe(3);
    expect(claimedAt[2]).toBeLessThan(1_000);
  });

  it("after a release pauses claims until a health check passes (NG4)", async () => {
    attempts.ends.push("released");
    attempts.maxRunning = 0;
    const answers: (Claim | null)[] = [claimFor("a1"), claimFor("a2")];
    const claimedAt: number[] = [];
    const checks: number[] = [];
    const started = Date.now();
    const shutdown = new AbortController();
    const ctx = {
      api: {
        claim: async () => {
          claimedAt.push(Date.now() - started);
          const next = answers.shift() ?? null;
          if (next === null) shutdown.abort();
          return next;
        },
      },
      checkHealth: async () => {
        checks.push(Date.now() - started);
        if (checks.length === 1) throw new Error("no provider in worker.providers is usable");
      },
      live: () => ({ settings: { worker: { mode: "share", max_agents: 1 } }, providers: [] }),
      timings: { ...DEFAULT_TIMINGS, idleBackoffMs: [60_000], releaseRecheckMs: [100, 200] },
      log: silentLogger,
    } as unknown as WorkerContext;
    await pullLoop(ctx, shutdown.signal, () => 0.5);
    expect(attempts.maxRunning).toBe(1);
    // a1 is released: no claim until the second health check (after 100 ms, then 200 ms) passes.
    expect(checks.length).toBe(2);
    expect((checks[1] ?? 0) - (checks[0] ?? 0)).toBeGreaterThanOrEqual(200);
    expect(claimedAt[1] ?? 0).toBeGreaterThanOrEqual(checks[1] ?? Infinity);
    expect((claimedAt[1] ?? 0) - (claimedAt[0] ?? 0)).toBeGreaterThanOrEqual(350);
    // a2 completes: the next claim follows at once.
    expect((claimedAt[2] ?? 0) - (claimedAt[1] ?? 0)).toBeLessThan(300);
  });

  it("fills up to max_agents slots at once and claims no more while they are full (NG8)", async () => {
    for (const maxAgents of [2, 1]) {
      attempts.maxRunning = 0;
      const answers: (Claim | null)[] = [claimFor("a1"), claimFor("a2"), claimFor("a3")];
      const shutdown = new AbortController();
      const ctx = {
        api: {
          claim: async () => {
            const next = answers.shift() ?? null;
            if (next === null) shutdown.abort();
            return next;
          },
        },
        live: () => ({ settings: { worker: { mode: "share", max_agents: maxAgents } }, providers: [] }),
        timings: { ...DEFAULT_TIMINGS, idleBackoffMs: [60_000] },
        log: silentLogger,
      } as unknown as WorkerContext;
      await pullLoop(ctx, shutdown.signal, () => 0.5);
      expect(attempts.maxRunning).toBe(maxAgents);
      expect(attempts.running).toBe(0);
    }
  });

  it("R-2 AC1: claims nothing while every configured provider is cooling down, and sleeps until the earliest reset", async () => {
    const started = Date.now();
    const cooldowns = new Cooldowns();
    cooldowns.restore("claude", started + 400);
    cooldowns.restore("codex", started + 250);
    const claimedAt: number[] = [];
    const shutdown = new AbortController();
    const ctx = {
      api: {
        claim: async () => {
          claimedAt.push(Date.now());
          shutdown.abort();
          return null;
        },
      },
      cooldowns,
      live: () => ({ settings: { worker: { mode: "share", max_agents: 1 } }, providers: [{ name: "claude" }, { name: "codex" }] }),
      timings: { ...DEFAULT_TIMINGS, idleBackoffMs: [60_000] },
      log: silentLogger,
    } as unknown as WorkerContext;
    await pullLoop(ctx, shutdown.signal, () => 0.5);
    expect(claimedAt.length).toBe(1);
    // The earliest reset is codex's (250 ms); the claim comes then, not before and not at claude's.
    expect((claimedAt[0] ?? 0) - started).toBeGreaterThanOrEqual(240);
    expect((claimedAt[0] ?? 0) - started).toBeLessThan(400);
  });
});
