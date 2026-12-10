// A claimed MERGE job (G2): run the merge loop and complete DONE, or FAILED with its cause.
import { join } from "node:path";
import type { Claim } from "../client/decode.ts";
import { AttemptFailure } from "../domain/failure.ts";
import type { AttemptHandle, JobResult } from "./attempt.ts";
import type { WorkerContext } from "./context.ts";
import { runMergeJob } from "./mergeJob.ts";

/** Steps handled per MERGE claim at most (G3). */
export const MERGE_STEPS_PER_CLAIM = 20;

export async function runMergeAttempt(ctx: WorkerContext, claim: Claim, handle: AttemptHandle): Promise<JobResult> {
  const workspace = claim.run.workspace;
  const merge = claim.merge;
  if (!workspace || !merge) throw new AttemptFailure("HARNESS", "a MERGE claim without a run workspace or merge state");
  const report = await runMergeJob({
    attemptId: claim.attempt_id,
    workspace,
    merge,
    server: ctx.api,
    location: { workspaces: ctx.live().settings.worker.workspaces, reposDir: ctx.paths.repos },
    integrationDir: join(ctx.paths.worktrees, `${claim.attempt_id}-integration`),
    retry: { delaysMs: ctx.timings.retryDelaysMs, signal: handle.signal },
    maxSteps: MERGE_STEPS_PER_CLAIM,
    log: ctx.log,
    signal: handle.signal,
  });
  const lines = [
    ...report.merged.map((s) => `- merged ${s}`),
    ...report.adopted.map((s) => `- adopted ${s}`),
    ...report.conflicts.map((s) => `- conflict ${s} (RESOLVE step created)`),
  ];
  return { outcome: "DONE", result_md: `# Merge\n\n${lines.length ? lines.join("\n") : "Nothing was pending."}\n` };
}
