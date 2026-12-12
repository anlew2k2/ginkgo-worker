// The MERGE job loop (G2, G3, MR5, operations.md §Vòng merge). One MERGE attempt per run handles the repositories
// of `merge.repositories` in order, each in its own checkout and integration worktree. In a repository, each round
// fetches its integration branch and pending step branches and compares origin with that repository's
// integration_head:
//   equal                         → merge --no-ff the oldest pending step → pending-merge (CAS) → push ff →
//                                   merged → delete the step branch (best effort)
//   origin == pending_merge.head  → adopt (pushed but not recorded)
//   two-parent merge of integration_head and a pending head with the tree of a fresh merge → adopt
//   anything else (deleted too)   → FAILED INTEGRATION_DIVERGED, naming the repository
//   merge conflict                → merge --abort → conflict (server creates the RESOLVE step in that repository)
// Every server call returns the merge state of the whole run; the loop reads the repository it is working on.
// At most `maxSteps` steps per claim across all repositories; then DONE (the server creates a new MERGE job while
// merges are pending). The integration branch is only ever pushed fast-forward.
import { ApiError, isLeaseLost } from "../client/api.ts";
import type { ConflictResult, MergeRepository, MergeState, PendingStep } from "../client/decode.ts";
import { AttemptFailure, LeaseLost } from "../domain/failure.ts";
import type { Logger } from "../lib/log.ts";
import { retryTransient, type RetryPolicy } from "../lib/retry.ts";
import {
  commitExists,
  commitParents,
  deleteRemoteBranch,
  mergedTree,
  mergeInto,
  mergeMessage,
  MergeFailedError,
  pushBranch,
  removeWorktree,
  treeOf,
} from "../services/git/repo.ts";
import { fetchOrFail, isTransient, openCheckout, type RepoLocation } from "./gitAccess.ts";

export interface MergeServer {
  pendingMerge(attemptId: string, body: { step_id: string; head: string; base: string }): Promise<MergeState>;
  merged(attemptId: string, body: { step_id: string; head: string }): Promise<MergeState>;
  adopt(attemptId: string, body: { step_id: string; head: string }): Promise<MergeState>;
  conflict(attemptId: string, body: { step_id: string }): Promise<ConflictResult>;
}

export interface MergeJobInput {
  attemptId: string;
  merge: MergeState;
  server: MergeServer;
  location: RepoLocation;
  /** Detached integration worktree for the repository at `position` in `merge.repositories`. */
  integrationDir: (position: number) => string;
  retry: RetryPolicy;
  maxSteps: number;
  log: Logger;
  signal?: AbortSignal;
}

export interface MergeReport {
  merged: string[];
  adopted: string[];
  conflicts: string[];
}

/** The repository being merged: its checkout, integration worktree and the run's latest merge state. */
interface RepoRound {
  input: MergeJobInput;
  repository: string;
  checkout: string;
  integrationDir: string;
  report: MergeReport;
  state: MergeState;
}

async function call<T>(input: MergeJobInput, work: () => Promise<T>): Promise<T> {
  try {
    return await retryTransient(work, isTransient, input.retry);
  } catch (error) {
    if (isLeaseLost(error)) throw new LeaseLost({ cause: error });
    if (error instanceof ApiError) throw new AttemptFailure("GIT", `the server refused a merge step: ${error.message}`, { cause: error });
    throw error;
  }
}

/** The entry of `repository` in the run's merge state. */
function repoState(state: MergeState, repository: string): MergeRepository {
  const entry = state.repositories.find((r) => r.repository === repository);
  if (!entry) throw new AttemptFailure("HARNESS", `the server's merge state has no repository ${repository}`);
  return entry;
}

function current(round: RepoRound): MergeRepository {
  return repoState(round.state, round.repository);
}

/** The pending step whose head is the second parent of `origin`, when origin is a valid merge commit to adopt. */
async function adoptableMerge(checkout: string, origin: string, repo: MergeRepository): Promise<PendingStep | null> {
  const parents = await commitParents(checkout, origin);
  if (parents.length !== 2 || parents[0] !== repo.integration_head) return null;
  const step = repo.pending.find((p) => p.head_commit === parents[1]);
  if (!step) return null;
  const expected = await mergedTree(checkout, repo.integration_head, step.head_commit);
  return expected !== null && expected === (await treeOf(checkout, origin)) ? step : null;
}

function diverged(repo: MergeRepository, origin: string | null): AttemptFailure {
  const where = origin === null ? "is missing on origin" : `is at ${origin} on origin`;
  const pending = repo.pending_merge ? ` (pending merge ${repo.pending_merge.head})` : "";
  return new AttemptFailure(
    "INTEGRATION_DIVERGED",
    `integration branch ${repo.integration_branch} of ${repo.repository} ${where}; the server's integration head is ${repo.integration_head}${pending}`,
  );
}

/** Run merge rounds until nothing is pending or `maxSteps` steps were handled. Throws AttemptFailure or LeaseLost. */
export async function runMergeJob(input: MergeJobInput): Promise<MergeReport> {
  const report: MergeReport = { merged: [], adopted: [], conflicts: [] };
  let state = input.merge;
  let handled = 0;
  for (const [position, { repository }] of input.merge.repositories.entries()) {
    if (handled >= input.maxSteps || input.signal?.aborted) break;
    if (repoState(state, repository).pending.length === 0) continue;
    const checkout = (await openCheckout(repository, input.location, input.retry)).path;
    const round: RepoRound = { input, repository, checkout, integrationDir: input.integrationDir(position), report, state };
    try {
      handled += await mergeRepository(round, input.maxSteps - handled);
    } finally {
      await removeWorktree(checkout, round.integrationDir).catch(() => undefined);
    }
    state = round.state;
  }
  return report;
}

/** Merge rounds in one repository; returns the number of steps handled. */
async function mergeRepository(round: RepoRound, budget: number): Promise<number> {
  const { input, checkout, report } = round;
  let handled = 0;
  while (handled < budget && current(round).pending.length > 0) {
    if (input.signal?.aborted) break;
    const repo = current(round);
    const heads = await fetchOrFail(checkout, [repo.integration_branch, ...repo.pending.map((p) => p.branch)], input.retry);
    const origin = heads.get(repo.integration_branch) ?? null;
    if (origin !== null && origin === repo.integration_head) {
      const step = repo.pending[0];
      if (!step) break;
      round.state = await mergeOne(round, step, origin);
      handled++;
      continue;
    }
    const pending = repo.pending_merge;
    if (origin !== null && pending !== null && origin === pending.head) {
      round.state = await call(input, () => input.server.adopt(input.attemptId, { step_id: pending.step_id, head: origin }));
      report.adopted.push(pending.step_id);
      const step = repo.pending.find((p) => p.step_id === pending.step_id);
      if (step) await deleteStepBranches(checkout, step.branch);
      handled++;
      continue;
    }
    const adoptable = origin === null ? null : await adoptableMerge(checkout, origin, repo);
    if (origin !== null && adoptable !== null) {
      round.state = await call(input, () => input.server.adopt(input.attemptId, { step_id: adoptable.step_id, head: origin }));
      report.adopted.push(adoptable.step_id);
      await deleteStepBranches(checkout, adoptable.branch);
      handled++;
      continue;
    }
    throw diverged(repo, origin);
  }
  return handled;
}

async function mergeOne(round: RepoRound, step: PendingStep, base: string): Promise<MergeState> {
  const { input, checkout, report, repository } = round;
  if (!(await commitExists(checkout, step.head_commit))) {
    throw new AttemptFailure("GIT", `head ${step.head_commit} of step ${step.step_id} is not on origin of ${repository} (branch ${step.branch})`);
  }
  let merged: { head: string } | "conflict";
  try {
    merged = await mergeInto(checkout, round.integrationDir, base, step.head_commit, mergeMessage(step.step_id));
  } catch (error) {
    if (error instanceof MergeFailedError)
      throw new AttemptFailure("GIT", `merging ${step.step_id} into ${repository} failed: ${error.stderr.trim().slice(0, 500)}`, { cause: error });
    throw error;
  }
  if (merged === "conflict") {
    const result = await call(input, () => input.server.conflict(input.attemptId, { step_id: step.step_id }));
    report.conflicts.push(step.step_id);
    input.log.info("merge.conflict", { step_id: step.step_id, repository, resolve_step_id: result.resolve_step_id });
    return result.merge;
  }
  const head = merged.head;
  const recorded = await call(input, () => input.server.pendingMerge(input.attemptId, { step_id: step.step_id, head, base }));
  const branch = repoState(recorded, repository).integration_branch;
  const pushed = await retryTransient(() => pushBranch(checkout, head, branch, { kind: "fast-forward" }), isTransient, input.retry);
  if (pushed === "rejected") {
    // Origin moved meanwhile: the next round compares it again (adopt, or diverged).
    input.log.warn("merge.push_rejected", { step_id: step.step_id, repository });
    return recorded;
  }
  const state = await call(input, () => input.server.merged(input.attemptId, { step_id: step.step_id, head }));
  report.merged.push(step.step_id);
  await deleteStepBranches(checkout, step.branch);
  return state;
}

/**
 * Best effort: the merged step's branch, plus every conflicted branch a merged RESOLVE step contains (a RESOLVE of a
 * RESOLVE, `<step>.resolve-1.resolve-1`, also contains `<step>.resolve-1` and `<step>`).
 */
export async function deleteStepBranches(checkout: string, branch: string): Promise<void> {
  const names = [branch];
  for (let name = branch; /\.resolve-[0-9]+$/.test(name);) {
    name = name.replace(/\.resolve-[0-9]+$/, "");
    names.push(name);
  }
  for (const name of names) await deleteRemoteBranch(checkout, name).catch(() => undefined);
}
