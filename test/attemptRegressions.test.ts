// Review regressions for the attempt lifecycle (items 3, 5, 10) and the API 3.0 release and lease-lost paths (NG4).
import { execFileSync } from "node:child_process";
import { mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, TransportError } from "../src/services/ginkgo-client/api.ts";
import type { Heartbeat as HeartbeatBody } from "../src/services/ginkgo-client/decode.ts";
import { AttemptFailure, CancelRequested, LeaseLost, ReleaseRequired } from "../src/domain/failure.ts";
import { silentLogger } from "../src/lib/log.ts";
import { settlementForError, SHUTDOWN_REASON, ShutdownRequested, startHeartbeat } from "../src/usecases/attempt.ts";
import { sendComplete, sendRelease, type Sender } from "../src/usecases/delivery.ts";
import type { Completion } from "../src/services/ginkgo-client/decode.ts";
import { sleep } from "../src/lib/time.ts";
import { DEFAULT_TIMINGS } from "../src/usecases/context.ts";
import { readResult } from "../src/usecases/stepJob.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ginkgo-attreg-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

async function failure(path: string): Promise<AttemptFailure> {
  const error = await readResult({ result: path }).then(
    () => null,
    (e: unknown) => e,
  );
  if (!(error instanceof AttemptFailure)) throw new Error(`expected AttemptFailure, got ${String(error)}`);
  return error;
}

function aborted(reason: unknown): AbortSignal {
  const c = new AbortController();
  c.abort(reason);
  return c.signal;
}

/** A heartbeat every 10 ms answering with `reply`; resolves once it stopped the attempt or after 500 ms. */
async function beatWith(reply: () => Promise<HeartbeatBody>): Promise<unknown> {
  const controller = new AbortController();
  const hb = startHeartbeat(
    { api: { heartbeat: reply }, timings: { ...DEFAULT_TIMINGS, heartbeatMs: 10, leaseMs: 60_000 }, log: silentLogger },
    "a1",
    controller,
  );
  for (let waited = 0; !controller.signal.aborted && waited < 500; waited += 10) await sleep(10);
  hb.stop();
  return controller.signal.aborted ? controller.signal.reason : null;
}

describe("heartbeat", () => {
  it("abandons on LEASE_LOST, on ATTEMPT_CLOSED and on any other 409 (for example after the user released the run)", async () => {
    for (const error of [
      new ApiError(409, "LEASE_LOST", "gone"),
      new ApiError(409, "ATTEMPT_CLOSED", "closed"),
      new ApiError(409, "UNKNOWN", "run released"),
    ]) {
      expect(
        await beatWith(async () => {
          throw error;
        }),
      ).toBeInstanceOf(LeaseLost);
    }
  });

  it("stops with CancelRequested on cancel_requested and keeps going through transient failures", async () => {
    expect(await beatWith(async () => ({ lease_expires_at: "x", cancel_requested: true }))).toBeInstanceOf(CancelRequested);
    expect(
      await beatWith(async () => {
        throw new TransportError("blip");
      }),
    ).toBeNull();
  });
});

describe("reading result.md (review 5)", () => {
  it("refuses a FIFO without blocking", async () => {
    const path = join(dir, "result.md");
    execFileSync("mkfifo", [path]);
    const error = await failure(path);
    expect(error.failureCause).toBe("INVALID_OUTPUT");
    expect(error.detail).toContain("regular file");
  }, 5_000);

  it("refuses a symlink (for example to /dev/zero)", async () => {
    const path = join(dir, "result.md");
    await symlink("/dev/zero", path);
    expect((await failure(path)).detail).toContain("regular file");
  }, 5_000);

  it("refuses a result over 4 MiB", async () => {
    const path = join(dir, "result.md");
    await writeFile(path, `${"x".repeat(4 * 1024 * 1024 + 10)}\n\`\`\`json\n{"outcome":"DONE"}\n\`\`\`\n`);
    expect((await failure(path)).detail).toContain("larger than 4 MiB");
  });

  it("still reads a regular result", async () => {
    const path = join(dir, "result.md");
    await writeFile(path, '# Ok\n\n```json\n{"outcome":"DONE"}\n```\n');
    expect((await readResult({ result: path })).decision).toEqual({ outcome: "DONE" });
  });
});

describe("stop requests win over the errors they cause (review 10)", () => {
  const harness = new AttemptFailure("HARNESS", "input download interrupted");

  it("reports CANCELLED, not FAILED, when a cancel interrupted the job", () => {
    expect(settlementForError(harness, aborted(new CancelRequested()))).toEqual({ kind: "complete", result: { outcome: "CANCELLED", result_md: "" } });
  });

  it("releases on shutdown (no attempt lost) and abandons on a lost lease, even instead of a release", () => {
    expect(settlementForError(harness, aborted(new ShutdownRequested()))).toEqual({ kind: "release", reason: SHUTDOWN_REASON });
    expect(settlementForError(harness, aborted(new LeaseLost()))).toEqual({ kind: "abandon" });
    expect(settlementForError(new ReleaseRequired("no provider"), aborted(new LeaseLost()))).toEqual({ kind: "abandon" });
    expect(settlementForError(new ApiError(409, "ATTEMPT_CLOSED", "closed"), new AbortController().signal)).toEqual({ kind: "abandon" });
  });

  it("keeps the failure when nothing asked to stop, and releases when the worker cannot do the run", () => {
    expect(settlementForError(harness, new AbortController().signal)).toMatchObject({
      kind: "complete",
      result: { outcome: "FAILED", failure: { cause: "HARNESS" } },
    });
    expect(settlementForError(new ReleaseRequired("no configured provider can run"), new AbortController().signal)).toEqual({
      kind: "release",
      reason: "no configured provider can run",
    });
  });

  it("bounds the release reason to 2000 characters", () => {
    expect(new ReleaseRequired("x".repeat(5_000)).reason).toHaveLength(2_000);
  });
});

function ctxWith(release: (id: string, body: unknown) => Promise<unknown>) {
  const completes: Completion[] = [];
  const ctx = {
    api: {
      release,
      complete: async (_id: string, body: Completion) => {
        completes.push(body);
        return {};
      },
    },
    timings: { ...DEFAULT_TIMINGS, retryDelaysMs: [1] },
    log: silentLogger,
    outbox: join(dir, "outbox"),
  } as unknown as Sender;
  return { ctx, completes };
}

describe("sending a release", () => {
  const target = { attemptId: "0193f000-0000-7000-8000-0000000000a0", runId: "r1", workflowVersion: "v1.0.0", keepHold: false };
  it("falls back to FAILED/HARNESS only when the server refuses the release", async () => {
    const { ctx, completes } = ctxWith(async () => {
      throw new ApiError(400, "INVALID_REQUEST", "bad reason");
    });
    expect(await sendRelease(ctx, target, SHUTDOWN_REASON)).toBe("completed");
    expect(completes).toMatchObject([{ outcome: "FAILED", failure: { cause: "HARNESS", detail: expect.stringContaining(SHUTDOWN_REASON) } }]);
  });

  it("keeps a release the server never received in the outbox for the next start, instead of failing the attempt (R-4)", async () => {
    const { ctx, completes } = ctxWith(async () => {
      throw new TransportError("down");
    });
    expect(await sendRelease(ctx, { ...target, attemptId: "0193f000-0000-7000-8000-0000000000a1" }, SHUTDOWN_REASON)).toBe("released");
    expect(completes).toEqual([]);
    expect(await readdir(join(dir, "outbox"))).toEqual(["0193f000-0000-7000-8000-0000000000a1.json"]);
  });

  it("is released when the server accepts it, and abandoned on a lost lease", async () => {
    const ok = ctxWith(async () => ({}));
    expect(await sendRelease(ok.ctx, target, SHUTDOWN_REASON)).toBe("released");
    expect(ok.completes).toEqual([]);
    const lost = ctxWith(async () => {
      throw new ApiError(409, "LEASE_LOST", "gone");
    });
    expect(await sendRelease(lost.ctx, target, SHUTDOWN_REASON)).toBe("abandoned");
    expect(lost.completes).toEqual([]);
  });

  it("sends keep_hold only when the run folder holds work (R-6), and the 3.4 body otherwise", async () => {
    const bodies: unknown[] = [];
    const { ctx } = ctxWith(async (_id: string, body: unknown) => {
      bodies.push(body);
      return {};
    });
    await sendRelease(ctx, { ...target, keepHold: true }, SHUTDOWN_REASON);
    await sendRelease(ctx, { ...target, attemptId: "0193f000-0000-7000-8000-0000000000a2" }, SHUTDOWN_REASON);
    expect(bodies).toEqual([{ reason: SHUTDOWN_REASON, keep_hold: true }, { reason: SHUTDOWN_REASON }]);
  });
});

describe("fencing and secret hygiene (R-20)", () => {
  it("AC1: with failing heartbeats, stops the provider at lease minus two heartbeat intervals, before the lease could lapse", async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const timings = { ...DEFAULT_TIMINGS, heartbeatMs: 50, leaseMs: 600 };
      let beats = 0;
      const hb = startHeartbeat(
        {
          api: {
            heartbeat: async () => {
              // The first beat (sent at 50 ms) succeeds; every later one fails as if the server were unreachable.
              if (++beats === 1) return { lease_expires_at: "x", cancel_requested: false };
              throw new TransportError("down");
            },
          },
          timings,
          log: silentLogger,
        },
        "a1",
        controller,
      );
      // Stop at 50 + 600 - 2 × 50 = 550 ms, before the lease of the last success (650 ms) could lapse.
      await vi.advanceTimersByTimeAsync(549);
      expect(controller.signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(controller.signal.reason).toBeInstanceOf(LeaseLost);
      hb.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("S2: arms the fence from the latest successful send, also when an older beat answers last", async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const ok = { lease_expires_at: "x", cancel_requested: false };
      const first: { answer?: (value: HeartbeatBody) => void } = {};
      let beats = 0;
      const hb = startHeartbeat(
        {
          api: {
            heartbeat: () => {
              beats++;
              if (beats === 1) return new Promise<HeartbeatBody>((resolve) => (first.answer = resolve));
              if (beats === 2) return Promise.resolve(ok);
              return Promise.reject(new TransportError("down"));
            },
          },
          timings: { ...DEFAULT_TIMINGS, heartbeatMs: 10, leaseMs: 100 },
          log: silentLogger,
        },
        "a1",
        controller,
      );
      // Beat 1 is sent at 10 ms and answers at 30 ms; beat 2, sent at 20 ms, answered at once. Fence: 80 ms after 20 ms.
      await vi.advanceTimersByTimeAsync(30);
      first.answer?.(ok);
      await vi.advanceTimersByTimeAsync(65);
      expect(controller.signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(5);
      expect(controller.signal.reason).toBeInstanceOf(LeaseLost);
      hb.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("S2: a beat still in flight when the heartbeat stopped does not re-arm the fence", async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const pending: { answer?: (value: HeartbeatBody) => void } = {};
      const hb = startHeartbeat(
        {
          api: { heartbeat: () => new Promise<HeartbeatBody>((resolve) => (pending.answer = resolve)) },
          timings: { ...DEFAULT_TIMINGS, heartbeatMs: 10, leaseMs: 100 },
          log: silentLogger,
        },
        "a1",
        controller,
      );
      await vi.advanceTimersByTimeAsync(10);
      hb.stop();
      pending.answer?.({ lease_expires_at: "x", cancel_requested: false });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(controller.signal.aborted).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("AC2: redacts tokens in failure details and release reasons sent to the server", async () => {
    const reasons: string[] = [];
    const { ctx, completes } = ctxWith(async (...args: unknown[]) => {
      const body = args[1] as { reason: string };
      reasons.push(body.reason);
      return {};
    });
    await sendRelease(
      ctx,
      { attemptId: "0193f000-0000-7000-8000-0000000000a2", runId: "r1", workflowVersion: "v1.0.0", keepHold: false },
      "claude (unavailable): stderr: token gk_w_abcdef123456 refused",
    );
    expect(reasons).toEqual(["claude (unavailable): stderr: token gk_w_[REDACTED] refused"]);
    await sendComplete(ctx, "0193f000-0000-7000-8000-0000000000a2", {
      outcome: "FAILED",
      failure: { cause: "PROVIDER", detail: "push failed: ghp_abcdefghijklmnopqrstuvwxyz0123456789" },
      workflow_version: "v1.0.0",
      result_md: "",
    });
    expect(completes[0]?.failure?.detail).toBe("push failed: ghp_[REDACTED]");
  });
});

describe("delivery at shutdown (S1)", () => {
  it("retries only over the bounded delays once shutdown is requested, and leaves the rest to the outbox", async () => {
    const attemptId = "0193f000-0000-7000-8000-0000000000a3";
    let tries = 0;
    const { ctx } = ctxWith(async () => {
      tries++;
      throw new TransportError("down");
    });
    const shutdown = new AbortController();
    setTimeout(() => shutdown.abort(), 100);
    const started = Date.now();
    const end = await sendRelease(ctx, { attemptId, runId: "r1", workflowVersion: "v1.0.0", keepHold: false }, SHUTDOWN_REASON, {
      deadline: Date.now() + 60_000,
      stop: shutdown.signal,
    });
    expect(end).toBe("released");
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(tries).toBeGreaterThan(1);
    expect(await readdir(join(dir, "outbox"))).toEqual([`${attemptId}.json`]);
  });
});
