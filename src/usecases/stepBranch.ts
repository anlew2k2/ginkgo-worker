// Step worktrees and step branches (G5, G4, G7):
// - code-writing steps run in their own worktree on `ginkgo/<run_id>/<step_id>` from `start_commit`
//   (START_COMMIT_MISSING when it cannot be reached), or from the step branch on origin when it descends from
//   start_commit: the work an earlier attempt kept; read-only steps get a detached worktree at integration_head;
// - before `complete`: clean worktree, head descends from start_commit (RESOLVE: and contains the conflicted head),
//   heartbeat, then push the step branch with `--force-with-lease` at the value read; a rejection is INVALID_OUTPUT;
// - NEEDS_HUMAN: the commits made so far are pushed the same way (best effort) so the attempt after the answer
//   continues from them; uncommitted changes are not kept;
// - last-stage branch verification compares `ls-remote` with integration_head.
import type { RunWorkspace } from "../client/decode.ts";
import { AttemptFailure } from "../domain/failure.ts";
import { retryTransient, type RetryPolicy } from "../lib/retry.ts";
import { addWorktree, commitExists, isAncestor, isClean, pushBranch, remoteBranch, revParse } from "../services/git/repo.ts";
import { fetchOrFail, isTransient, openCheckout, type RepoLocation } from "./gitAccess.ts";

export function stepBranchName(runId: string, stepId: string): string {
  return `ginkgo/${runId}/${stepId}`;
}

export interface PreparedWorktree {
  checkout: string;
  path: string;
}

export interface PreparedCodeWorktree extends PreparedWorktree {
  /** Head of the step branch an earlier attempt kept on origin, when the worktree starts there; else null. */
  resumedFrom: string | null;
}

export interface CodeWorktreeInput {
  workspace: RunWorkspace;
  runId: string;
  stepId: string;
  startCommit: string;
  /** RESOLVE: the conflicted step's branch, fetched so the agent can merge `origin/<branch>`. */
  resolveBranch: string | null;
  path: string;
  location: RepoLocation;
  retry: RetryPolicy;
}

export async function prepareCodeWorktree(input: CodeWorktreeInput): Promise<PreparedCodeWorktree> {
  const checkout = (await openCheckout(input.workspace.repository, input.location, input.retry)).path;
  const stepBranch = stepBranchName(input.runId, input.stepId);
  const branches = [input.workspace.integration_branch, stepBranch, ...(input.resolveBranch ? [input.resolveBranch] : [])];
  const heads = await fetchOrFail(checkout, branches, input.retry);
  if (!(await commitExists(checkout, input.startCommit))) {
    throw new AttemptFailure("START_COMMIT_MISSING", `start commit ${input.startCommit} of ${input.stepId} is not reachable from origin`);
  }
  const kept = heads.get(stepBranch) ?? null;
  const resumedFrom = kept !== null && kept !== input.startCommit && (await isAncestor(checkout, input.startCommit, kept)) ? kept : null;
  await addWorktree(checkout, input.path, resumedFrom ?? input.startCommit, stepBranch);
  return { checkout, path: input.path, resumedFrom };
}

export async function prepareReadWorktree(workspace: RunWorkspace, path: string, location: RepoLocation, retry: RetryPolicy): Promise<PreparedWorktree> {
  const checkout = (await openCheckout(workspace.repository, location, retry)).path;
  await fetchOrFail(checkout, [workspace.integration_branch], retry);
  if (!(await commitExists(checkout, workspace.integration_head))) {
    throw new AttemptFailure("GIT", `integration head ${workspace.integration_head} is not reachable from origin`);
  }
  await addWorktree(checkout, path, workspace.integration_head, null);
  return { checkout, path };
}

export interface FinishCodeInput {
  checkout: string;
  worktree: string;
  branch: string;
  startCommit: string;
  /** RESOLVE: the head the result must contain. */
  mustContain: string | null;
  /** Lease check right before the push; throws LeaseLost. */
  heartbeat: () => Promise<void>;
  retry: RetryPolicy;
}

/** Check the worktree and push the step branch. Returns the head to report as `git.head_commit`. */
export async function finishCodeStep(input: FinishCodeInput): Promise<string> {
  if (!(await isClean(input.worktree)))
    throw new AttemptFailure("INVALID_OUTPUT", "the worktree has uncommitted or untracked changes; commit all work and leave it clean");
  const head = await revParse(input.worktree, "HEAD");
  if (head === null) throw new AttemptFailure("INVALID_OUTPUT", "the worktree has no HEAD commit");
  if (!(await isAncestor(input.worktree, input.startCommit, head))) {
    throw new AttemptFailure(
      "INVALID_OUTPUT",
      `HEAD ${head} does not descend from the start commit ${input.startCommit}; do not rewrite history or switch branches`,
    );
  }
  if (input.mustContain !== null && !(await isAncestor(input.worktree, input.mustContain, head))) {
    throw new AttemptFailure(
      "INVALID_OUTPUT",
      `HEAD ${head} does not contain the conflicted head ${input.mustContain}; merge origin/<branch> and commit the merge`,
    );
  }
  if (head === input.startCommit) return head;
  await input.heartbeat();
  const expect = await retryTransient(() => remoteBranch(input.checkout, input.branch), isTransient, input.retry);
  const pushed = await retryTransient(() => pushBranch(input.checkout, head, input.branch, { kind: "lease", expect }), isTransient, input.retry);
  if (pushed === "rejected") throw new AttemptFailure("INVALID_OUTPUT", `the push of ${input.branch} was rejected because origin changed meanwhile`);
  return head;
}

export type PreserveCodeInput = Omit<FinishCodeInput, "mustContain">;

/**
 * NEEDS_HUMAN on a code-writing step: push the committed work so the attempt after the answer continues from it.
 * Returns the head kept on origin, or null when there is nothing to keep (no new commits, or history rewritten).
 */
export async function preserveCodeStep(input: PreserveCodeInput): Promise<string | null> {
  const head = await revParse(input.worktree, "HEAD");
  if (head === null || head === input.startCommit || !(await isAncestor(input.worktree, input.startCommit, head))) return null;
  await input.heartbeat();
  const expect = await retryTransient(() => remoteBranch(input.checkout, input.branch), isTransient, input.retry);
  if (expect === head) return head;
  const pushed = await retryTransient(() => pushBranch(input.checkout, head, input.branch, { kind: "lease", expect }), isTransient, input.retry);
  return pushed === "pushed" ? head : null;
}

export type Delivery = { delivered: true; commit: string } | { delivered: false; explanation: string };

/** G7: the integration branch on origin must be at integration_head. */
export async function verifyDelivery(workspace: RunWorkspace, location: RepoLocation, retry: RetryPolicy): Promise<Delivery> {
  const checkout = (await openCheckout(workspace.repository, location, retry)).path;
  let origin: string | null;
  try {
    origin = await retryTransient(() => remoteBranch(checkout, workspace.integration_branch), isTransient, retry);
  } catch (error) {
    return {
      delivered: false,
      explanation: `Ginkgo could not read the integration branch \`${workspace.integration_branch}\` on origin: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (origin === workspace.integration_head) return { delivered: true, commit: origin };
  const where = origin === null ? "is missing on origin" : `is at \`${origin}\` on origin`;
  return {
    delivered: false,
    explanation: `Ginkgo could not verify the delivered branch: \`${workspace.integration_branch}\` ${where}, but the run's integration head is \`${workspace.integration_head}\`. Restore the branch (for example push \`${workspace.integration_head}\` to it) or tell Ginkgo how to proceed, then answer this question to verify again.`,
  };
}
