// Preparing a STEP attempt (worker.md §Thực thi một step, steps 2-4): the verified workflow files, the input
// files, the run folder (NG5) and prompt.md. A problem of this machine that the worker cannot fix (the workflows
// site or the server unreachable, the local disk failing) releases the run (NG4); a problem of the workflow or
// the claim itself fails the attempt with HARNESS, since another worker would meet it too.
import { mkdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { isLeaseLost, TransportError } from "../services/ginkgo-client/api.ts";
import type { Claim, ClaimStep } from "../services/ginkgo-client/decode.ts";
import { parseArtifactRefs, type ArtifactRef } from "../domain/artifacts.ts";
import { AttemptFailure, LeaseLost, ReleaseRequired } from "../domain/failure.ts";
import { actionScope } from "../domain/skills.ts";
import { findStage, type WorkflowStage, type WorkflowStep } from "../domain/workflow.ts";
import { retryTransient } from "../lib/retry.ts";
import { createAttemptDirs, writeInput, type AttemptDirs } from "../services/inputs.ts";
import { assemblePrompt, type TakeoverFailure } from "../services/prompt/assemble.ts";
import { checkArtifacts, type ArtifactProblem } from "../services/artifacts.ts";
import { openRunFolder, type RunFolder } from "../services/runFolder.ts";
import { clearRunSession } from "../services/runSession.ts";
import { earlierWorkKeys, readRunState, startRunState } from "../services/runState.ts";
import { loadWorkflow, WorkflowUnavailable, type LoadedWorkflow } from "../services/workflow/cache.ts";
import type { WorkerContext } from "./context.ts";

export interface PreparedStep {
  workflow: LoadedWorkflow;
  stage: WorkflowStage;
  runFolder: RunFolder;
  /** Downloaded input contents by ref. */
  inputs: ReadonlyMap<string, string>;
  /** The run folder exists but the run went on elsewhere since it last ran here (A→B→A, R-5). */
  stale?: boolean;
  /** Files the earlier results under Inputs list that the run folder does not hold as listed (R-5). */
  artifactProblems?: readonly ArtifactProblem[];
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Run a local file operation; its failure is a problem of this machine, so the run is released. */
async function locally<T>(what: string, operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    throw new ReleaseRequired(`${what} failed on this worker: ${message(error)}`, { cause: error });
  }
}

export async function loadStepWorkflow(ctx: WorkerContext, claim: Claim, step: ClaimStep): Promise<{ workflow: LoadedWorkflow; stage: WorkflowStage }> {
  const ref = { slug: claim.run.workflow_slug, version: claim.run.workflow_version, hash: claim.run.workflow_hash };
  let workflow: LoadedWorkflow;
  try {
    workflow = await loadWorkflow(ref, ctx.workflowsUrl, ctx.paths.workflows, ctx.fetchWorkflow);
  } catch (error) {
    const detail = `workflow ${ref.slug}/${ref.version} is unavailable: ${message(error)}`;
    // Bad or missing content is the same for every worker; an unreachable site or a broken local cache is not.
    if (error instanceof WorkflowUnavailable && !error.unreachable) throw new AttemptFailure("HARNESS", detail, { cause: error });
    throw new ReleaseRequired(detail, { cause: error });
  }
  const stage = findStage(workflow.index, step.stage_id);
  if (!stage) throw new AttemptFailure("HARNESS", `stage ${step.stage_id} is not in workflow ${ref.slug}/${ref.version}`);
  return { workflow, stage };
}

/** Download every input of the claim and write inputs/, plus inputs/stage.md from the workflow; returns the contents by ref. */
export async function writeInputs(
  ctx: WorkerContext,
  claim: Claim,
  dirs: AttemptDirs,
  workflow: LoadedWorkflow,
  stage: WorkflowStage,
): Promise<Map<string, string>> {
  await locally("creating the attempt directory", () => createAttemptDirs(dirs));
  const contents = new Map<string, string>();
  for (const input of claim.inputs) {
    let content: string;
    try {
      content = await retryTransient(
        () => ctx.api.input(claim.attempt_id, input.ref),
        (e) => e instanceof TransportError,
        { delaysMs: ctx.timings.retryDelaysMs },
      );
    } catch (error) {
      if (isLeaseLost(error)) throw new LeaseLost({ cause: error });
      const detail = `cannot download input ${input.ref}: ${message(error)}`;
      if (error instanceof TransportError) throw new ReleaseRequired(detail, { cause: error });
      throw new AttemptFailure("HARNESS", detail, { cause: error });
    }
    contents.set(input.ref, content);
    await locally(`writing input ${input.name}`, () => writeInput(dirs, input.name, content));
  }
  await locally("writing input stage.md", () => writeInput(dirs, "stage.md", workflow.files.get(stage.instruction) ?? ""));
  return contents;
}

/** NG5: the run folder, created at the run's first step on this worker and kept for the whole run. */
export async function prepareRunFolder(ctx: WorkerContext, claim: Claim): Promise<RunFolder> {
  return locally("creating the run folder", () => openRunFolder(ctx.paths.runs, claim.run.run_id, claim.run.resumed_from_run_id ?? null));
}

/**
 * R-5 (W-7): whether the run folder is out of date, from its record of the run's earlier work. A new folder, or one
 * without a record (from before the record existed; it never gets one), is not out of date; a new folder starts an empty record, so an
 * attempt after one that did not validate still sees that the earlier work is missing. The claim's earlier work is
 * recorded only with the step's own result, once it validated (S4): until then every attempt sees the folder out of
 * date. An out-of-date folder's session is forgotten, so no later attempt resumes it.
 */
export async function runFolderOutOfDate(ctx: Pick<WorkerContext, "paths" | "log">, claim: Claim, runFolder: RunFolder): Promise<boolean> {
  const earlier = earlierWorkKeys(claim);
  const seen = await readRunState(runFolder.path);
  const warn = (error: unknown) => ctx.log.warn("run_state.write_failed", { attempt_id: claim.attempt_id, error });
  if (runFolder.created && seen === null) await startRunState(runFolder.path).catch(warn);
  const unseen = runFolder.created || seen === null ? [] : earlier.filter((key) => !seen.has(key));
  if (unseen.length === 0) return false;
  ctx.log.warn("run_folder.out_of_date", { attempt_id: claim.attempt_id, run_id: claim.run.run_id, done_elsewhere: unseen });
  await clearRunSession(ctx.paths.sessions, claim.run.run_id).catch(warn);
  return true;
}

/** Earlier results that feed this step: the plan, stage results and dependencies. */
function isEarlierResult(ref: string): boolean {
  return ref === "plan" || ref.startsWith("stages/") || ref.startsWith("deps/");
}

/** The file references the claim's earlier results (plan, stage results, dependencies) carry. */
export function earlierResultRefs(claim: Claim, contents: ReadonlyMap<string, string>): ArtifactRef[] {
  return claim.inputs.filter((input) => isEarlierResult(input.ref)).flatMap((input) => parseArtifactRefs(contents.get(input.ref) ?? ""));
}

/** R-5 (W-5): the files that earlier results list with checksums but that the run folder does not hold as listed. */
export async function earlierArtifactProblems(
  ctx: Pick<WorkerContext, "log">,
  claim: Claim,
  runFolder: RunFolder,
  contents: ReadonlyMap<string, string>,
): Promise<ArtifactProblem[]> {
  const problems = await checkArtifacts(runFolder.path, earlierResultRefs(claim, contents)).catch((error: unknown) => {
    ctx.log.warn("artifacts.check_failed", { attempt_id: claim.attempt_id, error });
    return [];
  });
  if (problems.length > 0) ctx.log.warn("artifacts.earlier_not_matching", { attempt_id: claim.attempt_id, count: problems.length });
  return problems;
}

/** A question in transcript.md (`## Question #<n>`) or an attempt in attempts.md (`- Attempt <i>`), protocol.md §10. */
const QUESTION_LINE = /^## Question #/m;
const ATTEMPT_LINE = /^- Attempt /m;

/**
 * The run has work from before this step: earlier stages, this stage's plan or dependencies, a question to the
 * user or an earlier attempt of this step. A run folder that is new although such work exists means the run moved
 * here from another worker, for example after it waited for the user (NG9), or its folder was deleted.
 */
export function hasEarlierWork(claim: Claim, contents: ReadonlyMap<string, string>): boolean {
  if (claim.inputs.some((input) => input.ref === "plan" || input.ref.startsWith("stages/") || input.ref.startsWith("deps/"))) return true;
  return QUESTION_LINE.test(contents.get("transcript") ?? "") || ATTEMPT_LINE.test(contents.get("attempts") ?? "");
}

/** The workflow text for this step: the declared step's instruction, or the plan node's content. */
function stepInstruction(step: ClaimStep, workflow: LoadedWorkflow, stage: WorkflowStage): string {
  if (step.instruction_step_id) {
    const declared = stage.steps.find((s) => s.id === step.instruction_step_id);
    if (!declared) throw new AttemptFailure("HARNESS", `declared step ${step.instruction_step_id} is not in stage ${stage.id}`);
    return workflow.files.get(declared.instruction) ?? "";
  }
  if (step.content === null) throw new AttemptFailure("HARNESS", `step ${step.step_id} has neither an instruction step nor content`);
  return step.content;
}

/** The declared step whose instruction this step runs (a replan synthesis runs its declared synthesis's), if any. */
export function declaredStepOf(step: ClaimStep, stage: WorkflowStage): WorkflowStep | undefined {
  return step.instruction_step_id ? stage.steps.find((s) => s.id === step.instruction_step_id) : undefined;
}

/** Which prompt to write besides prompt.md. */
export type PromptVariant = { continued: { actionsGiven: ReadonlySet<string> } } | { takeover: readonly TakeoverFailure[] };

/**
 * Write prompt.md and return its path. With `continued`, write prompt-continued.md instead, for going on in the
 * run's session, which was already given those actions; with `takeover`, prompt-takeover.md, for a new session after
 * sessions that failed earlier in the attempt (R-3).
 */
export async function writePrompt(ctx: WorkerContext, claim: Claim, dirs: AttemptDirs, prepared: PreparedStep, variant?: PromptVariant): Promise<string> {
  const continued = variant && "continued" in variant ? variant.continued : undefined;
  const takeover = variant && "takeover" in variant ? variant.takeover : undefined;
  const step = claim.step;
  const actions: { id: string; content: string }[] = [];
  const skills: { id: string; scope: string; path: string; content: string }[] = [];
  for (const id of step.actions) {
    const content = prepared.workflow.files.get(`actions/${id}.md`);
    if (content === undefined) throw new AttemptFailure("HARNESS", `action ${id} is not in workflow ${claim.run.workflow_slug}/${claim.run.workflow_version}`);
    const scope = actionScope(content);
    if (scope === null) actions.push({ id, content });
    else skills.push({ id, scope, path: join(dirs.skills, `${id}.md`), content });
  }
  if (skills.length > 0)
    await locally("writing the skill files", async () => {
      await mkdir(dirs.skills, { recursive: true, mode: 0o700 });
      for (const skill of skills) await writeFile(skill.path, skill.content, { mode: 0o600 });
    });
  const text = await assemblePrompt({
    stepType: step.type,
    stepId: step.step_id,
    stageId: step.stage_id,
    attemptDir: dirs.root,
    resultPath: dirs.result,
    inputsDir: dirs.inputs,
    scratchDir: dirs.scratch,
    runFolder: prepared.runFolder.path,
    movedFromAnotherWorker: prepared.runFolder.created && hasEarlierWork(claim, prepared.inputs),
    staleFolder: prepared.stale === true,
    artifactProblems: prepared.artifactProblems ?? [],
    workspaces: ctx.live().settings.worker.workspaces,
    replansLeft: claim.limits.replans_left,
    maxPlanSteps: claim.limits.max_plan_steps,
    isLastStage: step.stage_index === step.stage_count - 1,
    instruction: stepInstruction(step, prepared.workflow, prepared.stage),
    actions,
    skills: skills.map(({ id, scope, path }) => ({ id, scope, path })),
    ...(continued ? { continued } : {}),
    ...(takeover ? { takeover } : {}),
  });
  const path = continued ? dirs.promptContinued : takeover ? dirs.promptTakeover : dirs.prompt;
  await locally(`writing ${basename(path)}`, () => writeFile(path, text, { mode: 0o600 }));
  return path;
}
