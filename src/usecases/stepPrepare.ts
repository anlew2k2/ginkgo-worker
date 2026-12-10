// Preparing a STEP attempt (worker.md §Thực thi một step, steps 2-4): the verified workflow files, the input
// files, the working directory (step worktree, read-only worktree or scratch directory) and prompt.md.
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isLeaseLost } from "../client/api.ts";
import type { Claim, ClaimStep } from "../client/decode.ts";
import { AttemptFailure, LeaseLost } from "../domain/failure.ts";
import { findStage, type WorkflowStage } from "../domain/workflow.ts";
import { retryTransient } from "../lib/retry.ts";
import { createAttemptDirs, writeInput, type AttemptDirs } from "../services/inputs.ts";
import { assemblePrompt, type GitMode } from "../services/prompt/assemble.ts";
import { loadWorkflow, type LoadedWorkflow } from "../services/workflow/cache.ts";
import type { WorkerContext } from "./context.ts";
import { isTransient } from "./gitAccess.ts";
import { prepareCodeWorktree, prepareReadWorktree, stepBranchName, type PreparedWorktree } from "./stepBranch.ts";

export interface PreparedStep {
  workflow: LoadedWorkflow;
  stage: WorkflowStage;
  /** The working directory and, for worktrees, the checkout it belongs to. */
  workdir: string;
  worktree: PreparedWorktree | null;
  git: GitMode;
}

export async function loadStepWorkflow(ctx: WorkerContext, claim: Claim, step: ClaimStep): Promise<{ workflow: LoadedWorkflow; stage: WorkflowStage }> {
  const ref = { slug: claim.run.workflow_slug, version: claim.run.workflow_version, hash: claim.run.workflow_hash };
  let workflow: LoadedWorkflow;
  try {
    workflow = await loadWorkflow(ref, ctx.workflowsUrl, ctx.paths.workflows, ctx.fetchWorkflow);
  } catch (error) {
    throw new AttemptFailure("HARNESS", `workflow ${ref.slug}/${ref.version} is unavailable: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    });
  }
  const stage = findStage(workflow.index, step.stage_id);
  if (!stage) throw new AttemptFailure("HARNESS", `stage ${step.stage_id} is not in workflow ${ref.slug}/${ref.version}`);
  return { workflow, stage };
}

/** Download every input of the claim and write inputs/, plus inputs/stage.md from the workflow. */
export async function writeInputs(ctx: WorkerContext, claim: Claim, dirs: AttemptDirs, workflow: LoadedWorkflow, stage: WorkflowStage): Promise<void> {
  await createAttemptDirs(dirs);
  for (const input of claim.inputs) {
    let content: string;
    try {
      content = await retryTransient(() => ctx.api.input(claim.attempt_id, input.ref), isTransient, { delaysMs: ctx.timings.retryDelaysMs });
    } catch (error) {
      if (isLeaseLost(error)) throw new LeaseLost({ cause: error });
      throw new AttemptFailure("HARNESS", `cannot download input ${input.ref}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
    await writeInput(dirs, input.name, content);
  }
  await writeInput(dirs, "stage.md", workflow.files.get(stage.instruction) ?? "");
}

export async function prepareWorkdir(
  ctx: WorkerContext,
  claim: Claim,
  step: ClaimStep,
  dirs: AttemptDirs,
): Promise<Pick<PreparedStep, "workdir" | "worktree" | "git">> {
  const workspace = claim.run.workspace;
  const location = { workspaces: ctx.live().settings.worker.workspaces, reposDir: ctx.paths.repos };
  const retry = { delaysMs: ctx.timings.retryDelaysMs };
  const path = join(ctx.paths.worktrees, claim.attempt_id);
  if (step.writes_code) {
    if (!workspace)
      throw new AttemptFailure(
        "GIT",
        `step ${step.step_id} writes code, but the run has no workspace yet; a synthesis must return a workspace before code-writing steps run`,
      );
    if (!step.start_commit) throw new AttemptFailure("HARNESS", `code-writing step ${step.step_id} was claimed without a start_commit`);
    const worktree = await prepareCodeWorktree({
      workspace,
      runId: claim.run.run_id,
      stepId: step.step_id,
      startCommit: step.start_commit,
      resolveBranch: step.resolves?.branch ?? null,
      path,
      location,
      retry,
    });
    return {
      workdir: worktree.path,
      worktree,
      git: { mode: "write", stepBranch: stepBranchName(claim.run.run_id, step.step_id), startCommit: step.start_commit, resumedFrom: worktree.resumedFrom },
    };
  }
  if (workspace) {
    const worktree = await prepareReadWorktree(workspace, path, location, retry);
    return { workdir: worktree.path, worktree, git: { mode: "read", integrationHead: workspace.integration_head } };
  }
  await mkdir(dirs.work, { recursive: true, mode: 0o700 });
  return { workdir: dirs.work, worktree: null, git: { mode: "none" } };
}

/** The workflow text for this step: the declared step's instruction, or the plan node's content. */
function stepInstruction(step: ClaimStep, workflow: LoadedWorkflow, stage: WorkflowStage): string | null {
  if (step.type === "resolve") return null;
  if (step.instruction_step_id) {
    const declared = stage.steps.find((s) => s.id === step.instruction_step_id);
    if (!declared) throw new AttemptFailure("HARNESS", `declared step ${step.instruction_step_id} is not in stage ${stage.id}`);
    return workflow.files.get(declared.instruction) ?? "";
  }
  if (step.content === null) throw new AttemptFailure("HARNESS", `step ${step.step_id} has neither an instruction step nor content`);
  return step.content;
}

export async function writePrompt(ctx: WorkerContext, claim: Claim, step: ClaimStep, dirs: AttemptDirs, prepared: PreparedStep): Promise<void> {
  const ws = claim.run.workspace;
  const actions = step.actions.map((id) => {
    const content = prepared.workflow.files.get(`actions/${id}.md`);
    if (content === undefined) throw new AttemptFailure("HARNESS", `action ${id} is not in workflow ${claim.run.workflow_slug}/${claim.run.workflow_version}`);
    return { id, content };
  });
  const text = await assemblePrompt({
    stepType: step.type,
    stepId: step.step_id,
    stageId: step.stage_id,
    attemptDir: dirs.root,
    resultPath: dirs.result,
    inputsDir: dirs.inputs,
    scratchDir: dirs.scratch,
    workdir: prepared.workdir,
    workspaces: ctx.live().settings.worker.workspaces,
    git: prepared.git,
    workspace: ws
      ? {
          repository: ws.repository,
          base_branch: ws.base_branch,
          base_commit: ws.base_commit,
          integration_branch: ws.integration_branch,
          integration_head: ws.integration_head,
        }
      : null,
    replansLeft: claim.limits.replans_left,
    maxPlanSteps: claim.limits.max_plan_steps,
    isLastStage: step.stage_index === step.stage_count - 1,
    resolve: step.resolves ? { stepId: step.resolves.step_id, branch: step.resolves.branch, head: step.resolves.head_commit } : null,
    instruction: stepInstruction(step, prepared.workflow, prepared.stage),
    actions,
  });
  await writeFile(dirs.prompt, text, { mode: 0o600 });
}
