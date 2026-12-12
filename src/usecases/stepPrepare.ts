// Preparing a STEP attempt (worker.md §Thực thi một step, steps 2-4): the verified workflow files, the input
// files, the working directory and prompt.md. The working directory (MR8) is the worktree of the step's
// repository for a code-writing step, a folder with one read-only worktree per repository for other steps of a
// run with workspaces, and an empty directory while the run has none.
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isLeaseLost } from "../client/api.ts";
import type { Claim, ClaimStep, RunWorkspace } from "../client/decode.ts";
import { AttemptFailure, LeaseLost } from "../domain/failure.ts";
import { findStage, type WorkflowStage } from "../domain/workflow.ts";
import { retryTransient } from "../lib/retry.ts";
import { createAttemptDirs, writeInput, type AttemptDirs } from "../services/inputs.ts";
import { assemblePrompt, type GitMode, type PromptWorkspace } from "../services/prompt/assemble.ts";
import { loadWorkflow, type LoadedWorkflow } from "../services/workflow/cache.ts";
import type { WorkerContext } from "./context.ts";
import { isTransient } from "./gitAccess.ts";
import { prepareReadFolder, type ReadFolder } from "./readFolder.ts";
import { prepareCodeWorktree, stepBranchName, type PreparedCodeWorktree } from "./stepBranch.ts";

export interface PreparedStep {
  workflow: LoadedWorkflow;
  stage: WorkflowStage;
  workdir: string;
  /** Code-writing steps: the worktree of the step's repository, and that repository's run workspace. */
  code: { worktree: PreparedCodeWorktree; workspace: RunWorkspace } | null;
  /** Read-only steps of a run with workspaces: the folder of read-only worktrees. */
  read: ReadFolder | null;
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

/** MR4: the run workspace a code-writing step changes; FAILED/GIT when the claim cannot name one. */
export function stepWorkspace(claim: Claim, step: ClaimStep): RunWorkspace {
  const workspaces = claim.run.workspaces;
  if (workspaces.length === 0)
    throw new AttemptFailure(
      "GIT",
      `step ${step.step_id} writes code, but the run has no workspaces yet; a synthesis must return workspaces before code-writing steps run`,
    );
  if (step.repository === null)
    throw new AttemptFailure(
      "GIT",
      `step ${step.step_id} writes code but has no repository: a code-writing step declared in index.yaml runs only in a run with exactly one repository (this run has ${workspaces.length})`,
    );
  const workspace = workspaces.find((ws) => ws.repository === step.repository);
  if (!workspace) throw new AttemptFailure("GIT", `step ${step.step_id} targets repository ${step.repository}, which is not a repository of the run`);
  return workspace;
}

export async function prepareWorkdir(
  ctx: WorkerContext,
  claim: Claim,
  step: ClaimStep,
  dirs: AttemptDirs,
): Promise<Pick<PreparedStep, "workdir" | "code" | "read" | "git">> {
  const workspaces = claim.run.workspaces;
  const location = { workspaces: ctx.live().settings.worker.workspaces, reposDir: ctx.paths.repos };
  const retry = { delaysMs: ctx.timings.retryDelaysMs };
  const path = join(ctx.paths.worktrees, claim.attempt_id);
  if (step.writes_code) {
    const workspace = stepWorkspace(claim, step);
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
      code: { worktree, workspace },
      read: null,
      git: { mode: "write", stepBranch: stepBranchName(claim.run.run_id, step.step_id), startCommit: step.start_commit, resumedFrom: worktree.resumedFrom },
    };
  }
  if (workspaces.length > 0) {
    const read = await prepareReadFolder(workspaces, path, location, retry);
    return { workdir: read.root, code: null, read, git: { mode: "read" } };
  }
  await mkdir(dirs.work, { recursive: true, mode: 0o700 });
  return { workdir: dirs.work, code: null, read: null, git: { mode: "none" } };
}

function promptWorkspace(ws: RunWorkspace, folder?: string): PromptWorkspace {
  return {
    repository: ws.repository,
    base_branch: ws.base_branch,
    base_commit: ws.base_commit,
    integration_branch: ws.integration_branch,
    integration_head: ws.integration_head,
    ...(folder === undefined ? {} : { folder }),
  };
}

/** The run's repositories for the prompt; a read-only step also gets each repository's folder. */
function promptWorkspaces(claim: Claim, prepared: PreparedStep): PromptWorkspace[] {
  return claim.run.workspaces.map((ws) => promptWorkspace(ws, prepared.read?.entries.find((e) => e.repository === ws.repository)?.path));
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
    runWorkspaces: promptWorkspaces(claim, prepared),
    stepWorkspace: prepared.code ? promptWorkspace(prepared.code.workspace) : null,
    replansLeft: claim.limits.replans_left,
    maxPlanSteps: claim.limits.max_plan_steps,
    isLastStage: step.stage_index === step.stage_count - 1,
    resolve: step.resolves ? { stepId: step.resolves.step_id, branch: step.resolves.branch, head: step.resolves.head_commit } : null,
    instruction: stepInstruction(step, prepared.workflow, prepared.stage),
    actions,
  });
  await writeFile(dirs.prompt, text, { mode: 0o600 });
}
