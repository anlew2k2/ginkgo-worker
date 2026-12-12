// Two-repository runs (MR4, MR7, MR8): the code worktree of a step's repository, the read-only folder layout and
// the per-repository delivery check, against real local origins.
import { readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Claim, ClaimStep, RunWorkspace } from "../../src/client/decode.ts";
import { AttemptFailure } from "../../src/domain/failure.ts";
import { changedWorkspaces, verifyDeliveries, verifyDelivery } from "../../src/usecases/delivery.ts";
import { prepareReadFolder, removeReadFolder } from "../../src/usecases/readFolder.ts";
import { finishCodeStep, prepareCodeWorktree } from "../../src/usecases/stepBranch.ts";
import { stepWorkspace } from "../../src/usecases/stepPrepare.ts";
import { createOrigin, pushCommit, remoteHead, sh, type GitFixture } from "../helpers/git.ts";

let api: GitFixture;
let web: GitFixture;
let apiWs: RunWorkspace;
let webWs: RunWorkspace;
const retry = { delaysMs: [] };

beforeEach(async () => {
  api = await createOrigin();
  web = await createOrigin();
  for (const fx of [api, web]) sh(fx.seed, ["push", "--quiet", "origin", `${fx.base}:refs/heads/feature/x`]);
  apiWs = { repository: api.origin, base_branch: "main", base_commit: api.base, integration_branch: "feature/x", integration_head: api.base };
  webWs = { repository: web.origin, base_branch: "main", base_commit: web.base, integration_branch: "feature/x", integration_head: web.base };
});
afterEach(async () => {
  await api.cleanup();
  await web.cleanup();
});

const location = () => ({ workspaces: [api.root, web.root], reposDir: join(api.root, "repos") });

async function failure(work: () => unknown): Promise<AttemptFailure> {
  const error = await Promise.resolve()
    .then(work)
    .then(
      () => null,
      (e: unknown) => e,
    );
  if (!(error instanceof AttemptFailure)) throw new Error(`expected AttemptFailure, got ${String(error)}`);
  return error;
}

function claimWith(workspaces: RunWorkspace[]): Claim {
  return {
    attempt_id: "0193f000-0000-7000-8000-000000000009",
    kind: "STEP",
    lease_expires_at: "x",
    run: { run_id: "run-1", task_id: "t", workflow_slug: "s", workflow_version: "v1.0.0", workflow_hash: "h", workspaces, intent: null },
    step: null,
    limits: { max_plan_steps: 1, replans_left: 0, step_timeout_minutes: 1 },
    inputs: [],
    merge: null,
  };
}

const codeStep = (repository: string | null): ClaimStep => ({
  step_id: "impl.web",
  stage_id: "impl",
  stage_index: 0,
  stage_count: 1,
  local_id: "web",
  type: "task",
  source: "PLAN",
  instruction_step_id: null,
  depends_on: [],
  writes_code: true,
  repository,
  actions: [],
  content: "x",
  start_commit: null,
  resolves: null,
});

describe("code-writing step of a two-repository run (MR4)", () => {
  it("works in the worktree of its own repository, starting from that repository's head", async () => {
    const webHead = await pushCommit(web, web.base, "feature/x", { "web.txt": "web\n" });
    webWs = { ...webWs, integration_head: webHead };
    const workspace = stepWorkspace(claimWith([apiWs, webWs]), codeStep(web.origin));
    expect(workspace).toBe(webWs);
    const prepared = await prepareCodeWorktree({
      workspace,
      runId: "run-1",
      stepId: "impl.web",
      startCommit: webHead,
      resolveBranch: null,
      path: join(api.root, "wt", "impl.web"),
      location: location(),
      retry,
    });
    expect(prepared.checkout).toBe(web.seed);
    expect(sh(prepared.path, ["rev-parse", "HEAD"])).toBe(webHead);
    await writeFile(join(prepared.path, "more.txt"), "more\n");
    sh(prepared.path, ["add", "-A"]);
    sh(prepared.path, ["commit", "--quiet", "-m", "more"]);
    const head = await finishCodeStep({
      checkout: prepared.checkout,
      worktree: prepared.path,
      branch: "ginkgo/run-1/impl.web",
      startCommit: webHead,
      mustContain: null,
      heartbeat: async () => undefined,
      retry,
    });
    expect(remoteHead(web, "ginkgo/run-1/impl.web")).toBe(head);
    expect(remoteHead(api, "ginkgo/run-1/impl.web")).toBeNull();
  });

  it("fails FAILED/GIT when the claim names no repository, an unknown one, or the run has none", async () => {
    const declared = await failure(() => stepWorkspace(claimWith([apiWs, webWs]), codeStep(null)));
    expect(declared.failureCause).toBe("GIT");
    expect(declared.detail).toContain("exactly one repository (this run has 2)");
    expect((await failure(() => stepWorkspace(claimWith([apiWs]), codeStep(web.origin)))).detail).toContain("not a repository of the run");
    expect((await failure(() => stepWorkspace(claimWith([]), codeStep(web.origin)))).detail).toContain("no workspaces yet");
  });
});

describe("read-only folder (MR8)", () => {
  it("holds one detached worktree per repository at its integration head, named after the repository", async () => {
    const webHead = await pushCommit(web, web.base, "feature/x", { "web.txt": "web\n" });
    webWs = { ...webWs, integration_head: webHead };
    const root = join(api.root, "worktrees", "attempt-1");
    const folder = await prepareReadFolder([apiWs, webWs], root, location(), retry);
    // Both fixtures are `<tmp>/origin.git`: the second one is numbered.
    expect((await readdir(root)).toSorted()).toEqual(["origin", "origin-2"]);
    expect(folder.entries).toEqual([
      { repository: api.origin, path: join(root, "origin"), integrationHead: api.base },
      { repository: web.origin, path: join(root, "origin-2"), integrationHead: webHead },
    ]);
    expect(sh(join(root, "origin"), ["rev-parse", "HEAD"])).toBe(api.base);
    expect(sh(join(root, "origin-2"), ["rev-parse", "HEAD"])).toBe(webHead);
    expect(sh(join(root, "origin-2"), ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("HEAD");
    await removeReadFolder(folder);
    expect(await readdir(join(api.root, "worktrees"))).toEqual([]);
    expect(sh(web.seed, ["worktree", "list", "--porcelain"])).not.toContain("attempt-1");
  });

  it("leaves nothing behind when a later repository cannot be prepared", async () => {
    const root = join(api.root, "worktrees", "attempt-2");
    const broken = { ...webWs, integration_head: "0123456789abcdef0123456789abcdef01234567" };
    await failure(() => prepareReadFolder([apiWs, broken], root, location(), retry));
    expect(await readdir(join(api.root, "worktrees"))).toEqual([]);
    expect(sh(api.seed, ["worktree", "list", "--porcelain"])).not.toContain("attempt-2");
  });
});

describe("branch verification per repository (G7, MR7)", () => {
  it("delivers when origin is at integration_head, and explains otherwise", async () => {
    const head = await pushCommit(api, api.base, "feature/x", { "done.txt": "done\n" });
    apiWs = { ...apiWs, integration_head: head };
    expect(await verifyDelivery(apiWs, location(), retry)).toEqual({ delivered: true, commit: head });
    await pushCommit(api, head, "feature/x", { "late.txt": "late\n" });
    expect((await verifyDelivery(apiWs, location(), retry)).delivered).toBe(false);
    sh(api.seed, ["push", "--quiet", "origin", ":refs/heads/feature/x"]);
    const gone = await verifyDelivery(apiWs, location(), retry);
    expect(!gone.delivered && gone.explanation).toContain("missing on origin");
  });

  it("verifies only changed repositories and reports every branch when all match", async () => {
    const apiHead = await pushCommit(api, api.base, "feature/x", { "a.txt": "a\n" });
    const webHead = await pushCommit(web, web.base, "feature/x", { "w.txt": "w\n" });
    const both = [
      { ...apiWs, integration_head: apiHead },
      { ...webWs, integration_head: webHead },
    ];
    expect(await verifyDeliveries(both, location(), retry)).toEqual({
      delivered: true,
      branches: [
        { repository: api.origin, branch: "feature/x", commit: apiHead },
        { repository: web.origin, branch: "feature/x", commit: webHead },
      ],
    });
    const onlyApi = [{ ...apiWs, integration_head: apiHead }, webWs];
    expect(changedWorkspaces(onlyApi)).toEqual([onlyApi[0]]);
    expect(await verifyDeliveries(onlyApi, location(), retry)).toEqual({
      delivered: true,
      branches: [{ repository: api.origin, branch: "feature/x", commit: apiHead }],
    });
    expect(await verifyDeliveries([apiWs, webWs], location(), retry)).toEqual({ delivered: true, branches: [] });
  });

  it("names the one repository that does not match", async () => {
    const apiHead = await pushCommit(api, api.base, "feature/x", { "a.txt": "a\n" });
    const webHead = await pushCommit(web, web.base, "feature/x", { "w.txt": "w\n" });
    await pushCommit(web, webHead, "feature/x", { "late.txt": "late\n" });
    const result = await verifyDeliveries(
      [
        { ...apiWs, integration_head: apiHead },
        { ...webWs, integration_head: webHead },
      ],
      location(),
      retry,
    );
    expect(result.delivered).toBe(false);
    const explanation = result.delivered ? "" : result.explanation;
    expect(explanation).toContain("one repository");
    expect(explanation).toContain(`\`${web.origin}\``);
    expect(explanation).not.toContain(`\`${api.origin}\``);
  });
});
