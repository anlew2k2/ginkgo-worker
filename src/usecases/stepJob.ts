// One STEP attempt (worker.md §Thực thi một step): prepare inputs, working directory and prompt; run the agent;
// validate result.md and the plan graph; do the Git part (step branch push, integration branch creation,
// last-stage branch verification); return the structured result for `complete`.
import { rm } from "node:fs/promises";
import type { Claim, ClaimStep, Node, RunWorkspace, Usage } from "../client/decode.ts";
import { decide, type Decided } from "../domain/decide.ts";
import { AttemptFailure } from "../domain/failure.ts";
import { InvalidResult, parseResultMarkdown, type ParsedResult } from "../domain/result.ts";
import { actionCatalogue, type WorkflowStage } from "../domain/workflow.ts";
import { readRegularFileBounded } from "../lib/files.ts";
import { GitError } from "../services/git/git.ts";
import { removeWorktree } from "../services/git/repo.ts";
import { attemptDirs, type AttemptDirs } from "../services/inputs.ts";
import type { AttemptHandle, JobResult } from "./attempt.ts";
import type { WorkerContext } from "./context.ts";
import { createIntegrationBranch } from "./integrationBranch.ts";
import { runProviders } from "./providerRun.ts";
import { loadStepWorkflow, prepareWorkdir, writeInputs, writePrompt, type PreparedStep } from "./stepPrepare.ts";
import { finishCodeStep, preserveCodeStep, stepBranchName, verifyDelivery } from "./stepBranch.ts";

const DEPS_PREFIX = "deps/";

/** Local ids of steps of this stage known from the claim: the dependency inputs and the step itself. */
function existingLocalIds(claim: Claim, step: ClaimStep): string[] {
  const prefix = `${step.stage_id}.`;
  const fromDeps = claim.inputs.filter((i) => i.ref.startsWith(DEPS_PREFIX)).map((i) => i.ref.slice(DEPS_PREFIX.length));
  return [...fromDeps, ...step.depends_on, step.step_id].filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length));
}

function decideResult(parsed: ParsedResult, claim: Claim, step: ClaimStep, prepared: PreparedStep): Decided {
  const stage: WorkflowStage = prepared.stage;
  const synthesis = stage.steps.find((s) => s.type === "synthesis")?.id ?? "synthesis";
  const ws = claim.run.workspace;
  try {
    return decide(parsed.decision, {
      type: step.type,
      replansLeft: claim.limits.replans_left,
      runWorkspace: ws ? { repository: ws.repository, base_branch: ws.base_branch, integration_branch: ws.integration_branch } : null,
      graph: {
        declared: stage.steps.map((s) => s.id),
        synthesisId: synthesis,
        existing: existingLocalIds(claim, step),
        catalogue: actionCatalogue(prepared.workflow.index),
        maxNodes: claim.limits.max_plan_steps,
      },
    });
  } catch (error) {
    if (error instanceof InvalidResult) throw new AttemptFailure("INVALID_OUTPUT", error.reason, { cause: error });
    throw error;
  }
}

/** result.md is read like any untrusted file: a regular file of at most 4 MiB (X5), never a link, FIFO or device. */
export const MAX_RESULT_BYTES = 4 * 1024 * 1024;

export async function readResult(dirs: Pick<AttemptDirs, "result">): Promise<ParsedResult> {
  const read = await readRegularFileBounded(dirs.result, MAX_RESULT_BYTES);
  if (read.kind === "missing") throw new AttemptFailure("INVALID_OUTPUT", `the agent wrote no result.md (expected at ${dirs.result})`);
  if (read.kind === "not-regular") throw new AttemptFailure("INVALID_OUTPUT", "result.md must be a regular file, not a symlink, FIFO or device");
  if (read.kind === "too-large")
    throw new AttemptFailure(
      "INVALID_OUTPUT",
      `result.md is larger than 4 MiB (${read.bytes} bytes or more); keep it short (aim under 64 KiB) and point to commits, branches or links`,
    );
  try {
    return parseResultMarkdown(read.text);
  } catch (error) {
    if (error instanceof InvalidResult) throw new AttemptFailure("INVALID_OUTPUT", error.reason, { cause: error });
    throw error;
  }
}

function toNodes(decided: Decided): Node[] | undefined {
  if (decided.outcome !== "DONE" || !decided.nodes) return undefined;
  return decided.nodes.map((n) => ({ id: n.id, content: n.content, depends_on: n.depends_on, writes_code: n.writes_code, actions: n.actions }));
}

function needsDelivery(step: ClaimStep, decided: Decided, ws: RunWorkspace | null): ws is RunWorkspace {
  const closesStage = decided.outcome === "NO_OP" || (decided.outcome === "DONE" && decided.stage_result !== undefined);
  return step.type === "synthesis" && closesStage && step.stage_index === step.stage_count - 1 && ws !== null && ws.integration_head !== ws.base_commit;
}

/** Keeping NEEDS_HUMAN work is best effort: a Git failure must not lose the question; a lost lease still stops. */
async function keepWork(ctx: WorkerContext, attemptId: string, preserve: () => Promise<string | null>): Promise<void> {
  try {
    const kept = await preserve();
    if (kept !== null) ctx.log.info("step.work_kept", { attempt_id: attemptId, head: kept });
  } catch (error) {
    if (!(error instanceof GitError)) throw error;
    ctx.log.warn("step.keep_work_failed", { attempt_id: attemptId, error });
  }
}

async function finalize(
  ctx: WorkerContext,
  claim: Claim,
  step: ClaimStep,
  prepared: PreparedStep,
  parsed: ParsedResult,
  usage: Usage,
  handle: AttemptHandle,
): Promise<JobResult> {
  const decided = decideResult(parsed, claim, step, prepared);
  const retry = { delaysMs: ctx.timings.retryDelaysMs, signal: handle.signal };
  const location = { workspaces: ctx.live().settings.worker.workspaces, reposDir: ctx.paths.repos };
  const result: JobResult = { outcome: decided.outcome, result_md: parsed.markdown, usage };
  if (decided.outcome === "FAILED") {
    result.failure = { cause: "INVALID_OUTPUT", detail: `the agent reported FAILED: ${parsed.markdown.trim().slice(0, 2_000)}` };
    return result;
  }
  const nodes = toNodes(decided);
  if (nodes) result.nodes = nodes;
  if (decided.outcome === "DONE" && decided.stage_result) result.stage_result = decided.stage_result;
  if (step.writes_code && prepared.worktree && step.start_commit) {
    const code = {
      checkout: prepared.worktree.checkout,
      worktree: prepared.worktree.path,
      branch: stepBranchName(claim.run.run_id, step.step_id),
      startCommit: step.start_commit,
      heartbeat: () => handle.heartbeatNow(),
      retry,
    };
    if (decided.outcome === "DONE") {
      result.git = { head_commit: await finishCodeStep({ ...code, mustContain: step.type === "resolve" ? (step.resolves?.head_commit ?? null) : null }) };
    } else if (decided.outcome === "NO_OP") {
      // Only DONE merges (G5): commits of a step that turned out unnecessary, including work kept before a
      // question whose answer dropped it, must not reach the integration branch.
      result.git = { head_commit: step.start_commit };
    } else if (decided.outcome === "NEEDS_HUMAN") {
      await keepWork(ctx, claim.attempt_id, () => preserveCodeStep(code));
    }
  }
  if (step.type === "synthesis" && decided.outcome === "DONE" && decided.workspace) {
    result.workspace = await createIntegrationBranch({
      attemptId: claim.attempt_id,
      stepId: step.step_id,
      request: decided.workspace,
      intent: claim.run.intent,
      server: ctx.api,
      location,
      retry,
    });
  }
  const ws = claim.run.workspace;
  if (needsDelivery(step, decided, ws)) {
    const delivery = await verifyDelivery(ws, location, retry);
    if (delivery.delivered) {
      result.git = { ...result.git, branch_delivered: { repository: ws.repository, branch: ws.integration_branch, commit: delivery.commit } };
    } else {
      return { outcome: "NEEDS_HUMAN", result_md: `${delivery.explanation}\n\n---\n\n${parsed.markdown}`, usage };
    }
  }
  return result;
}

/** Where a fallback provider starts: the step branch at start_commit (or the kept work), or the detached integration head. */
function resetTarget(prepared: PreparedStep): { commit: string; branch: string | null } | null {
  if (prepared.git.mode === "write") return { commit: prepared.git.resumedFrom ?? prepared.git.startCommit, branch: prepared.git.stepBranch };
  if (prepared.git.mode === "read") return { commit: prepared.git.integrationHead, branch: null };
  return null;
}

export async function runStepJob(ctx: WorkerContext, claim: Claim, handle: AttemptHandle): Promise<JobResult> {
  const step = claim.step;
  if (!step) throw new AttemptFailure("HARNESS", "a STEP claim without a step");
  const dirs = attemptDirs(ctx.paths.attempts, claim.attempt_id);
  const deadline = Date.now() + claim.limits.step_timeout_minutes * 60_000;
  const { workflow, stage } = await loadStepWorkflow(ctx, claim, step);
  await writeInputs(ctx, claim, dirs, workflow, stage);
  const workdir = await prepareWorkdir(ctx, claim, step, dirs);
  const prepared: PreparedStep = { workflow, stage, ...workdir };
  try {
    await writePrompt(ctx, claim, step, dirs, prepared);
    const live = ctx.live();
    const run = await runProviders(ctx, {
      attemptId: claim.attempt_id,
      providers: live.providers,
      launch: {
        promptPath: dirs.prompt,
        attemptDir: dirs.root,
        workdir: prepared.workdir,
        scratchDir: dirs.scratch,
        readableDirs: [dirs.root, ...live.settings.worker.workspaces],
        fixture: {
          step_id: step.step_id,
          stage_id: step.stage_id,
          type: step.type,
          writes_code: step.writes_code,
          workdir: prepared.workdir,
          result_path: dirs.result,
          inputs_dir: dirs.inputs,
          resolve_branch: step.resolves?.branch ?? null,
        },
      },
      resultPath: dirs.result,
      deadline,
      signal: handle.signal,
      resetTo: resetTarget(prepared),
    });
    const parsed = await readResult(dirs);
    return await finalize(ctx, claim, step, prepared, parsed, run.usage, handle);
  } finally {
    if (prepared.worktree)
      await removeWorktree(prepared.worktree.checkout, prepared.worktree.path).catch((error: unknown) =>
        ctx.log.warn("worktree.remove_failed", { attempt_id: claim.attempt_id, error }),
      );
    // Scratch holds build output and tool caches an agent redirected there (it can reach gigabytes); nothing reads it later.
    await rm(dirs.scratch, { recursive: true, force: true }).catch((error: unknown) =>
      ctx.log.warn("scratch.remove_failed", { attempt_id: claim.attempt_id, error }),
    );
  }
}
