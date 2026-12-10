import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RunWorkspace } from "../../src/client/decode.ts";
import { AttemptFailure } from "../../src/domain/failure.ts";
import {
  finishCodeStep,
  prepareCodeWorktree,
  prepareReadWorktree,
  preserveCodeStep,
  verifyDelivery,
  type FinishCodeInput,
} from "../../src/usecases/stepBranch.ts";
import { createOrigin, pushCommit, remoteHead, sh, type GitFixture } from "../helpers/git.ts";

let fx: GitFixture;
let ws: RunWorkspace;
let heartbeats: number;
const retry = { delaysMs: [] };

beforeEach(async () => {
  fx = await createOrigin();
  sh(fx.seed, ["push", "--quiet", "origin", `${fx.base}:refs/heads/feature/x`]);
  ws = { repository: fx.origin, base_branch: "main", base_commit: fx.base, integration_branch: "feature/x", integration_head: fx.base };
  heartbeats = 0;
});
afterEach(() => fx.cleanup());

const location = () => ({ workspaces: [fx.root], reposDir: join(fx.root, "repos") });

async function prepare(stepId: string, start: string, resolveBranch: string | null = null) {
  return prepareCodeWorktree({
    workspace: ws,
    runId: "run-1",
    stepId,
    startCommit: start,
    resolveBranch,
    path: join(fx.root, "wt", stepId),
    location: location(),
    retry,
  });
}

function finish(checkout: string, worktree: string, stepId: string, start: string, mustContain: string | null = null): Promise<string> {
  const input: FinishCodeInput = {
    checkout,
    worktree,
    branch: `ginkgo/run-1/${stepId}`,
    startCommit: start,
    mustContain,
    heartbeat: async () => {
      heartbeats++;
    },
    retry,
  };
  return finishCodeStep(input);
}

async function failure(promise: Promise<unknown>): Promise<AttemptFailure> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  if (!(error instanceof AttemptFailure)) throw new Error(`expected AttemptFailure, got ${String(error)}`);
  return error;
}

describe("step branch (G5)", () => {
  it("finds the checkout in the workspaces, works on the step branch and pushes it after a heartbeat", async () => {
    const prepared = await prepare("impl.api", fx.base);
    expect(prepared.checkout).toBe(fx.seed);
    expect(sh(prepared.path, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("ginkgo/run-1/impl.api");
    await writeFile(join(prepared.path, "api.txt"), "api\n");
    sh(prepared.path, ["add", "-A"]);
    sh(prepared.path, ["commit", "--quiet", "-m", "api"]);
    const head = await finish(prepared.checkout, prepared.path, "impl.api", fx.base);
    expect(remoteHead(fx, "ginkgo/run-1/impl.api")).toBe(head);
    expect(heartbeats).toBe(1);
  });

  it("overwrites a step branch that does not descend from start_commit (lease at the value read)", async () => {
    const start = await pushCommit(fx, fx.base, "feature/x", { "s.txt": "s\n" });
    await pushCommit(fx, fx.base, "ginkgo/run-1/impl.api", { "old.txt": "old\n" });
    const prepared = await prepare("impl.api", start);
    expect(prepared.resumedFrom).toBeNull();
    expect(sh(prepared.path, ["rev-parse", "HEAD"])).toBe(start);
    await writeFile(join(prepared.path, "new.txt"), "new\n");
    sh(prepared.path, ["add", "-A"]);
    sh(prepared.path, ["commit", "--quiet", "-m", "new"]);
    const head = await finish(prepared.checkout, prepared.path, "impl.api", start);
    expect(remoteHead(fx, "ginkgo/run-1/impl.api")).toBe(head);
  });

  it("keeps committed work on NEEDS_HUMAN and the next attempt continues from it", async () => {
    const asking = await prepare("impl.ask", fx.base);
    await writeFile(join(asking.path, "half.txt"), "half\n");
    sh(asking.path, ["add", "-A"]);
    sh(asking.path, ["commit", "--quiet", "-m", "half"]);
    await writeFile(join(asking.path, "loose.txt"), "not committed\n");
    const input = {
      checkout: asking.checkout,
      worktree: asking.path,
      branch: "ginkgo/run-1/impl.ask",
      startCommit: fx.base,
      heartbeat: async () => {
        heartbeats++;
      },
      retry,
    };
    const kept = await preserveCodeStep(input);
    expect(kept).toBe(sh(asking.path, ["rev-parse", "HEAD"]));
    expect(remoteHead(fx, "ginkgo/run-1/impl.ask")).toBe(kept);
    expect(heartbeats).toBe(1);
    expect(await preserveCodeStep(input)).toBe(kept);

    const next = await prepare("impl.ask", fx.base);
    expect(next.resumedFrom).toBe(kept);
    expect(sh(next.path, ["rev-parse", "HEAD"])).toBe(kept);
    expect(sh(next.path, ["status", "--porcelain"])).toBe("");
    await writeFile(join(next.path, "rest.txt"), "rest\n");
    sh(next.path, ["add", "-A"]);
    sh(next.path, ["commit", "--quiet", "-m", "rest"]);
    const head = await finish(next.checkout, next.path, "impl.ask", fx.base);
    expect(remoteHead(fx, "ginkgo/run-1/impl.ask")).toBe(head);
  });

  it("keeps nothing on NEEDS_HUMAN without new commits", async () => {
    const prepared = await prepare("impl.none", fx.base);
    const kept = await preserveCodeStep({
      checkout: prepared.checkout,
      worktree: prepared.path,
      branch: "ginkgo/run-1/impl.none",
      startCommit: fx.base,
      heartbeat: async () => {
        heartbeats++;
      },
      retry,
    });
    expect(kept).toBeNull();
    expect(remoteHead(fx, "ginkgo/run-1/impl.none")).toBeNull();
    expect(heartbeats).toBe(0);
  });

  it("reports an unchanged head without pushing", async () => {
    const prepared = await prepare("impl.noop", fx.base);
    expect(await finish(prepared.checkout, prepared.path, "impl.noop", fx.base)).toBe(fx.base);
    expect(remoteHead(fx, "ginkgo/run-1/impl.noop")).toBeNull();
    expect(heartbeats).toBe(0);
  });

  it("rejects a dirty worktree", async () => {
    const prepared = await prepare("impl.dirty", fx.base);
    await writeFile(join(prepared.path, "loose.txt"), "x\n");
    const error = await failure(finish(prepared.checkout, prepared.path, "impl.dirty", fx.base));
    expect(error.failureCause).toBe("INVALID_OUTPUT");
    expect(error.detail).toContain("uncommitted");
  });

  it("rejects a head that does not descend from start_commit", async () => {
    const other = await pushCommit(fx, fx.base, "elsewhere", { "e.txt": "e\n" });
    const start = await pushCommit(fx, fx.base, "feature/x", { "s.txt": "s\n" });
    const prepared = await prepare("impl.rewrite", start);
    sh(prepared.path, ["fetch", "--quiet", "origin", "elsewhere"]);
    sh(prepared.path, ["reset", "--quiet", "--hard", other]);
    const error = await failure(finish(prepared.checkout, prepared.path, "impl.rewrite", start));
    expect(error.failureCause).toBe("INVALID_OUTPUT");
    expect(error.detail).toContain("does not descend");
  });

  it("reports START_COMMIT_MISSING when start_commit cannot be reached", async () => {
    const error = await failure(prepare("impl.lost", "0123456789abcdef0123456789abcdef01234567"));
    expect(error.failureCause).toBe("START_COMMIT_MISSING");
  });

  it("gives read-only steps a detached worktree at integration_head", async () => {
    const prepared = await prepareReadWorktree(ws, join(fx.root, "wt", "read"), location(), retry);
    expect(sh(prepared.path, ["rev-parse", "HEAD"])).toBe(fx.base);
    expect(sh(prepared.path, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("HEAD");
  });
});

describe("RESOLVE containment (G4)", () => {
  it("accepts a resolve head that contains the conflicted head and rejects one that does not", async () => {
    const integration = await pushCommit(fx, fx.base, "feature/x", { "shared.txt": "ours\n" });
    const conflicted = await pushCommit(fx, fx.base, "ginkgo/run-1/impl.b", { "shared.txt": "theirs\n" });
    ws = { ...ws, integration_head: integration };

    const skipped = await prepare("impl.b.resolve-1", integration, "ginkgo/run-1/impl.b");
    await writeFile(join(skipped.path, "other.txt"), "no merge\n");
    sh(skipped.path, ["add", "-A"]);
    sh(skipped.path, ["commit", "--quiet", "-m", "no merge"]);
    const error = await failure(finish(skipped.checkout, skipped.path, "impl.b.resolve-1", integration, conflicted));
    expect(error.failureCause).toBe("INVALID_OUTPUT");
    expect(error.detail).toContain("does not contain the conflicted head");

    const resolved = await prepare("impl.b.resolve-2", integration, "ginkgo/run-1/impl.b");
    const merge = (() => {
      try {
        return sh(resolved.path, ["merge", "--no-ff", "--no-edit", "origin/ginkgo/run-1/impl.b"]);
      } catch {
        return "conflict";
      }
    })();
    expect(merge).toBe("conflict");
    await writeFile(join(resolved.path, "shared.txt"), "ours and theirs\n");
    sh(resolved.path, ["add", "-A"]);
    sh(resolved.path, ["commit", "--quiet", "--no-edit"]);
    const head = await finish(resolved.checkout, resolved.path, "impl.b.resolve-2", integration, conflicted);
    expect(remoteHead(fx, "ginkgo/run-1/impl.b.resolve-2")).toBe(head);
  });
});

describe("branch verification (G7)", () => {
  it("delivers when origin is at integration_head, and explains otherwise", async () => {
    const head = await pushCommit(fx, fx.base, "feature/x", { "done.txt": "done\n" });
    ws = { ...ws, integration_head: head };
    expect(await verifyDelivery(ws, location(), retry)).toEqual({ delivered: true, commit: head });
    await pushCommit(fx, head, "feature/x", { "late.txt": "late\n" });
    const moved = await verifyDelivery(ws, location(), retry);
    expect(moved.delivered).toBe(false);
    sh(fx.seed, ["push", "--quiet", "origin", ":refs/heads/feature/x"]);
    const gone = await verifyDelivery(ws, location(), retry);
    expect(gone).toMatchObject({ delivered: false });
    expect(!gone.delivered && gone.explanation).toContain("missing on origin");
  });
});
