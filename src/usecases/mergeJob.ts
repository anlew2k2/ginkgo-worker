// The MERGE job loop (G2, G3, operations.md §Vòng merge). Each round fetches the integration branch and the
// pending step branches and compares origin with the server's integration_head:
//   equal                         → merge --no-ff the oldest pending step → pending-merge (CAS) → push ff →
//                                   merged → delete the step branch (best effort)
//   origin == pending_merge.head  → adopt (pushed but not recorded)
//   two-parent merge of integration_head and a pending head with the tree of a fresh merge → adopt
//   anything else (deleted too)   → FAILED INTEGRATION_DIVERGED
//   merge conflict                → merge --abort → conflict (server creates the RESOLVE step)
// At most `maxSteps` steps per claim; then DONE (the server creates a new MERGE job while merges are pending).
// The integration branch is only ever pushed fast-forward.
import { ApiError, isLeaseLost } from "../client/api.ts";
import type { ConflictResult, MergeState, PendingStep, RunWorkspace } from "../client/decode.ts";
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
  workspace: RunWorkspace;
  merge: MergeState;
  server: MergeServer;
  location: RepoLocation;
  /** Detached integration worktree for this attempt. */
  integrationDir: string;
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

async function call<T>(input: MergeJobInput, work: () => Promise<T>): Promise<T> {
  try {
    return await retryTransient(work, isTransient, input.retry);
  } catch (error) {
    if (isLeaseLost(error)) throw new LeaseLost({ cause: error });
    if (error instanceof ApiError) throw new AttemptFailure("GIT", `the server refused a merge step: ${error.message}`, { cause: error });
    throw error;
  }
}

/** The pending step whose head is the second parent of `origin`, when origin is a valid merge commit to adopt. */
async function adoptableMerge(checkout: string, origin: string, state: MergeState): Promise<PendingStep | null> {
  const parents = await commitParents(checkout, origin);
  if (parents.length !== 2 || parents[0] !== state.integration_head) return null;
  const step = state.pending.find((p) => p.head_commit === parents[1]);
  if (!step) return null;
  const expected = await mergedTree(checkout, state.integration_head, step.head_commit);
  return expected !== null && expected === (await treeOf(checkout, origin)) ? step : null;
}

function diverged(branch: string, origin: string | null, state: MergeState): AttemptFailure {
  const where = origin === null ? "is missing on origin" : `is at ${origin} on origin`;
  return new AttemptFailure(
    "INTEGRATION_DIVERGED",
    `integration branch ${branch} ${where}; the server's integration head is ${state.integration_head}${state.pending_merge ? ` (pending merge ${state.pending_merge.head})` : ""}`,
  );
}

/** Run merge rounds until nothing is pending or `maxSteps` steps were handled. Throws AttemptFailure or LeaseLost. */
export async function runMergeJob(input: MergeJobInput): Promise<MergeReport> {
  const branch = input.workspace.integration_branch;
  const checkout = (await openCheckout(input.workspace.repository, input.location, input.retry)).path;
  const report: MergeReport = { merged: [], adopted: [], conflicts: [] };
  let state = input.merge;
  let handled = 0;
  try {
    while (handled < input.maxSteps && state.pending.length > 0) {
      if (input.signal?.aborted) break;
      const heads = await fetchOrFail(checkout, [branch, ...state.pending.map((p) => p.branch)], input.retry);
      const origin = heads.get(branch) ?? null;
      if (origin !== null && origin === state.integration_head) {
        const step = state.pending[0];
        if (!step) break;
        state = await mergeOne(input, checkout, step, origin, report);
        handled++;
        continue;
      }
      const pending = state.pending_merge;
      if (origin !== null && pending !== null && origin === pending.head) {
        const current = state;
        state = await call(input, () => input.server.adopt(input.attemptId, { step_id: pending.step_id, head: origin }));
        report.adopted.push(pending.step_id);
        await cleanupBranch(input, checkout, current, pending.step_id);
        handled++;
        continue;
      }
      const adoptable = origin === null ? null : await adoptableMerge(checkout, origin, state);
      if (origin !== null && adoptable !== null) {
        state = await call(input, () => input.server.adopt(input.attemptId, { step_id: adoptable.step_id, head: origin }));
        report.adopted.push(adoptable.step_id);
        await deleteStepBranches(checkout, adoptable.branch);
        handled++;
        continue;
      }
      throw diverged(branch, origin, state);
    }
  } finally {
    await removeWorktree(checkout, input.integrationDir).catch(() => undefined);
  }
  return report;
}

async function cleanupBranch(input: MergeJobInput, checkout: string, state: MergeState, stepId: string): Promise<void> {
  const step = state.pending.find((p) => p.step_id === stepId);
  if (step) await deleteStepBranches(checkout, step.branch);
}

async function mergeOne(input: MergeJobInput, checkout: string, step: PendingStep, base: string, report: MergeReport): Promise<MergeState> {
  if (!(await commitExists(checkout, step.head_commit))) {
    throw new AttemptFailure("GIT", `head ${step.head_commit} of step ${step.step_id} is not on origin (branch ${step.branch})`);
  }
  let merged: { head: string } | "conflict";
  try {
    merged = await mergeInto(checkout, input.integrationDir, base, step.head_commit, mergeMessage(step.step_id));
  } catch (error) {
    if (error instanceof MergeFailedError)
      throw new AttemptFailure("GIT", `merging ${step.step_id} failed: ${error.stderr.trim().slice(0, 500)}`, { cause: error });
    throw error;
  }
  if (merged === "conflict") {
    const result = await call(input, () => input.server.conflict(input.attemptId, { step_id: step.step_id }));
    report.conflicts.push(step.step_id);
    input.log.info("merge.conflict", { step_id: step.step_id, resolve_step_id: result.resolve_step_id });
    return result.merge;
  }
  const head = merged.head;
  const recorded = await call(input, () => input.server.pendingMerge(input.attemptId, { step_id: step.step_id, head, base }));
  const pushed = await retryTransient(() => pushBranch(checkout, head, input.workspace.integration_branch, { kind: "fast-forward" }), isTransient, input.retry);
  if (pushed === "rejected") {
    // Origin moved meanwhile: the next round compares it again (adopt, or diverged).
    input.log.warn("merge.push_rejected", { step_id: step.step_id });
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
