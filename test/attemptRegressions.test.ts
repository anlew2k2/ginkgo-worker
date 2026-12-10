// Review regressions for the attempt lifecycle (items 3, 5, 10).
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiError, TransportError } from "../src/client/api.ts";
import type { Heartbeat as HeartbeatBody } from "../src/client/decode.ts";
import { AttemptFailure, CancelRequested, LeaseLost } from "../src/domain/failure.ts";
import { silentLogger } from "../src/lib/log.ts";
import { completionForError, ShutdownRequested, startHeartbeat } from "../src/usecases/attempt.ts";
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

function heartbeatWith(reply: () => Promise<HeartbeatBody>) {
  const controller = new AbortController();
  const hb = startHeartbeat(
    { api: { heartbeat: reply }, timings: { ...DEFAULT_TIMINGS, heartbeatMs: 3_600_000, retryDelaysMs: [5, 5] }, log: silentLogger },
    "a1",
    controller,
  );
  return { hb, controller };
}

describe("heartbeat before a push (review 3)", () => {
  it("throws when the lease cannot be confirmed (transient errors exhausted)", async () => {
    let calls = 0;
    const { hb } = heartbeatWith(async () => {
      calls++;
      throw new TransportError("network down");
    });
    await expect(hb.now()).rejects.toBeInstanceOf(AttemptFailure);
    expect(calls).toBe(3);
    hb.stop();
  });

  it("throws LeaseLost on 409 LEASE_LOST and CancelRequested on cancel_requested", async () => {
    const lost = heartbeatWith(async () => {
      throw new ApiError(409, "LEASE_LOST", "gone");
    });
    await expect(lost.hb.now()).rejects.toBeInstanceOf(LeaseLost);
    expect(lost.controller.signal.reason).toBeInstanceOf(LeaseLost);
    lost.hb.stop();
    const cancel = heartbeatWith(async () => ({ lease_expires_at: "x", cancel_requested: true }));
    await expect(cancel.hb.now()).rejects.toBeInstanceOf(CancelRequested);
    cancel.hb.stop();
  });

  it("resolves after a confirmed heartbeat, retrying a transient failure", async () => {
    let calls = 0;
    const { hb } = heartbeatWith(async () => {
      if (++calls === 1) throw new TransportError("blip");
      return { lease_expires_at: "x", cancel_requested: false };
    });
    await expect(hb.now()).resolves.toBeUndefined();
    hb.stop();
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
  const gitFailure = new AttemptFailure("GIT", "fetch interrupted");

  it("reports CANCELLED, not FAILED/GIT, when a cancel interrupted a Git retry", () => {
    expect(completionForError(gitFailure, aborted(new CancelRequested()))).toEqual({ outcome: "CANCELLED", result_md: "" });
  });

  it("reports HARNESS on shutdown and abandons on a lost lease", () => {
    expect(completionForError(gitFailure, aborted(new ShutdownRequested()))).toMatchObject({ outcome: "FAILED", failure: { cause: "HARNESS" } });
    expect(completionForError(gitFailure, aborted(new LeaseLost()))).toBeNull();
  });

  it("keeps the failure when nothing asked to stop", () => {
    expect(completionForError(gitFailure, new AbortController().signal)).toMatchObject({ outcome: "FAILED", failure: { cause: "GIT" } });
  });
});
