// Review regressions for the worker's Git handling (items 1, 4, 8, 9, 12).
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { decodeMergeState } from "../../src/client/decode.ts";
import { addWorktree, deleteRemoteBranch, resetWorktree, validIntegrationBranch } from "../../src/services/git/repo.ts";
import { providerEnv } from "../../src/services/providers/common.ts";
import { prepareReadFolder } from "../../src/usecases/readFolder.ts";
import { removeLeftoverWorktrees } from "../../src/usecases/startup.ts";
import { prepareCodeWorktree } from "../../src/usecases/stepBranch.ts";
import { createOrigin, pushCommit, remoteHead, sh, type GitFixture } from "../helpers/git.ts";

let fx: GitFixture;
beforeEach(async () => {
  fx = await createOrigin();
  sh(fx.seed, ["push", "--quiet", "origin", `${fx.base}:refs/heads/feature/x`]);
});
afterEach(() => fx.cleanup());

const workspace = () => ({ repository: fx.origin, base_branch: "main", base_commit: fx.base, integration_branch: "feature/x", integration_head: fx.base });
const prepare = (path: string) =>
  prepareCodeWorktree({
    workspace: workspace(),
    runId: "run-1",
    stepId: "impl.api",
    startCommit: fx.base,
    resolveBranch: null,
    path,
    location: { workspaces: [fx.root], reposDir: join(fx.root, "repos") },
    retry: { delaysMs: [] },
  });

describe("leftover worktrees (review 1)", () => {
  it("a retry gets the step branch even while an earlier attempt's worktree still holds it", async () => {
    const old = await prepare(join(fx.root, "worktrees", "attempt-1"));
    const retry = await prepare(join(fx.root, "worktrees", "attempt-2"));
    expect(sh(retry.path, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("ginkgo/run-1/impl.api");
    expect(sh(fx.seed, ["worktree", "list"])).not.toContain(old.path);
  });

  it("frees the branch of a worktree whose directory is already gone", async () => {
    const old = await prepare(join(fx.root, "worktrees", "attempt-1"));
    await import("node:fs/promises").then((fs) => fs.rm(old.path, { recursive: true, force: true }));
    const retry = await prepare(join(fx.root, "worktrees", "attempt-2"));
    expect(sh(retry.path, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("ginkgo/run-1/impl.api");
  });

  it("startup removes leftover engine worktrees and their step branches", async () => {
    const dir = join(fx.root, "worktrees");
    await prepare(join(dir, "attempt-1"));
    await mkdir(join(dir, "stray"), { recursive: true });
    expect(await removeLeftoverWorktrees(dir)).toBe(2);
    expect(sh(fx.seed, ["worktree", "list", "--porcelain"])).not.toContain("attempt-1");
    expect(sh(fx.seed, ["branch", "--list", "ginkgo/*"])).toBe("");
    expect(await import("node:fs/promises").then((fs) => fs.readdir(dir))).toEqual([]);
  });
});

describe("fallback reset (review 4)", () => {
  it("returns the worktree to the step branch without moving a branch the agent switched to", async () => {
    const wt = await prepare(join(fx.root, "worktrees", "attempt-1"));
    const other = await pushCommit(fx, fx.base, "user-topic", { "topic.txt": "t\n" });
    sh(fx.seed, ["branch", "user-local", other]);
    sh(wt.path, ["checkout", "--quiet", "user-local"]);
    await writeFile(join(wt.path, "junk.txt"), "junk\n");
    await resetWorktree(wt.path, fx.base, "ginkgo/run-1/impl.api");
    expect(sh(fx.seed, ["rev-parse", "user-local"])).toBe(other);
    expect(sh(wt.path, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("ginkgo/run-1/impl.api");
    expect(sh(wt.path, ["rev-parse", "HEAD"])).toBe(fx.base);
    expect(sh(wt.path, ["status", "--porcelain"])).toBe("");
  });

  it("detaches a read-only worktree at the given commit", async () => {
    const path = join(fx.root, "worktrees", "read");
    await addWorktree(fx.seed, path, fx.base, null);
    sh(path, ["checkout", "--quiet", "-b", "agent-made"]);
    await resetWorktree(path, fx.base, null);
    expect(sh(path, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("HEAD");
  });
});

describe("integration branch names (review 8)", () => {
  it.each(["@{-1}", "@", "feature@{1}"])("rejects %s", async (name) => {
    sh(fx.seed, ["checkout", "--quiet", "--detach", fx.base]);
    expect(await validIntegrationBranch(fx.seed, name)).toBe(false);
  });

  it("still accepts ordinary names", async () => {
    expect(await validIntegrationBranch(fx.seed, "feature/login-2")).toBe(true);
  });
});

describe("remote branch deletion guard (review 9)", () => {
  it("refuses to delete anything outside ginkgo/", async () => {
    await expect(deleteRemoteBranch(fx.seed, "main")).rejects.toThrow("only ginkgo/ step branches");
    await expect(deleteRemoteBranch(fx.seed, "feature/x")).rejects.toThrow("only ginkgo/ step branches");
    expect(remoteHead(fx, "main")).toBe(fx.base);
    expect(remoteHead(fx, "feature/x")).toBe(fx.base);
  });

  it("rejects merge state whose pending branch is not a step branch", () => {
    const sha = "a".repeat(40);
    const state = (branch: string) => ({
      repositories: [
        {
          repository: "r",
          integration_branch: "feature/x",
          integration_head: sha,
          pending_merge: null,
          pending: [{ step_id: "impl.a", branch, head_commit: sha }],
        },
      ],
    });
    expect(() => decodeMergeState(state("main"))).toThrow("merge.repositories[0].pending[0].branch");
    expect(decodeMergeState(state("ginkgo/0193f000-0000-7000-8000-000000000001/impl.a")).repositories[0]?.pending).toHaveLength(1);
    expect(() => decodeMergeState({ repositories: [] })).toThrow("merge.repositories");
  });
});

describe("agent push guard (review 12)", () => {
  it("makes an agent's git push fail while the worker's own push works", async () => {
    const wt = await prepare(join(fx.root, "worktrees", "attempt-1"));
    await writeFile(join(wt.path, "x.txt"), "x\n");
    sh(wt.path, ["add", "-A"]);
    sh(wt.path, ["commit", "--quiet", "-m", "x"]);
    const env = providerEnv(process.env, { promptPath: "/p", attemptDir: "/a", workdir: wt.path, scratchDir: fx.root, readableDirs: [] });
    const agentPush = () => execFileSync("git", ["push", "origin", "HEAD:refs/heads/agent-pushed"], { cwd: wt.path, env, stdio: "pipe" });
    expect(agentPush).toThrow("Command failed");
    expect(remoteHead(fx, "agent-pushed")).toBeNull();
    sh(wt.path, ["push", "--quiet", "origin", "HEAD:refs/heads/ginkgo/run-1/impl.api"]);
    expect(remoteHead(fx, "ginkgo/run-1/impl.api")).not.toBeNull();
  });
});

describe("leftover read-only folders (MR8)", () => {
  it("startup unregisters every worktree of a read-only step's folder", async () => {
    const dir = join(fx.root, "worktrees");
    await prepareReadFolder([workspace()], join(dir, "attempt-9"), { workspaces: [fx.root], reposDir: join(fx.root, "repos") }, { delaysMs: [] });
    expect(sh(fx.seed, ["worktree", "list", "--porcelain"])).toContain("attempt-9");
    expect(await removeLeftoverWorktrees(dir)).toBe(1);
    expect(sh(fx.seed, ["worktree", "list", "--porcelain"])).not.toContain("attempt-9");
    expect(await import("node:fs/promises").then((fs) => fs.readdir(dir))).toEqual([]);
  });
});
