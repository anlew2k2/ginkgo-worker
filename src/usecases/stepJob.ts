// One STEP attempt (worker.md §Thực thi một step): prepare inputs, the run folder and the prompt; run the agent
// in the run folder; validate result.md and the plan graph; return the structured result for `complete`. The
// worker does no Git (NG2): whatever the agent did with repositories is evidence in result.md.
import { rm } from "node:fs/promises";
import type { Claim, ClaimStep, Node, Usage } from "../services/ginkgo-client/decode.ts";
import { decide, type Decided } from "../domain/decide.ts";
import { AttemptFailure } from "../domain/failure.ts";
import { hitlLeakSignals } from "../domain/hitlLeak.ts";
import { parseArtifactRefs, refKey } from "../domain/artifacts.ts";
import { InvalidResult, parseResultMarkdown, type ParsedResult } from "../domain/result.ts";
import { actionCatalogue } from "../domain/workflow.ts";
import { readRegularFileBounded } from "../lib/files.ts";
import { attemptDirs, type AttemptDirs } from "../services/inputs.ts";
import { checkArtifacts } from "../services/artifacts.ts";
import { touchRunFolder } from "../services/runFolder.ts";
import { addRunState, completedWorkKeys, earlierWorkKeys } from "../services/runState.ts";
import { clearRunSession, readRunSession, writeRunSession, type RunSession } from "../services/runSession.ts";
import type { AttemptHandle, JobResult } from "./attempt.ts";
import type { WorkerContext } from "./context.ts";
import { runProviders } from "./providerRun.ts";
import {
  declaredStepOf,
  earlierArtifactProblems,
  earlierResultRefs,
  loadStepWorkflow,
  prepareRunFolder,
  runFolderOutOfDate,
  writeInputs,
  writePrompt,
  type PreparedStep,
} from "./stepPrepare.ts";
import type { ProviderRun } from "./providerRun.ts";

const DEPS_PREFIX = "deps/";

/** Local ids of steps of this stage known from the claim: the dependency inputs and the step itself. */
function existingLocalIds(claim: Claim, step: ClaimStep): string[] {
  const prefix = `${step.stage_id}.`;
  const fromDeps = claim.inputs.filter((i) => i.ref.startsWith(DEPS_PREFIX)).map((i) => i.ref.slice(DEPS_PREFIX.length));
  return [...fromDeps, ...step.depends_on, step.step_id].filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length));
}

function decideResult(parsed: ParsedResult, claim: Claim, prepared: PreparedStep): Decided {
  const step = claim.step;
  const stage = prepared.stage;
  const synthesis = stage.steps.find((s) => s.type === "synthesis")?.id ?? "synthesis";
  try {
    return decide(parsed.decision, {
      type: step.type,
      replansLeft: claim.limits.replans_left,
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
      `result.md is larger than 4 MiB (${read.bytes} bytes or more); keep it short (aim under 64 KiB) and point to files, commits or links`,
    );
  try {
    return parseResultMarkdown(read.text);
  } catch (error) {
    if (error instanceof InvalidResult) throw new AttemptFailure("INVALID_OUTPUT", error.reason, { cause: error });
    throw error;
  }
}

/** Run `work`; an AttemptFailure it throws (an invalid result) carries the attempt's usage, so spent work is counted. */
async function withUsage<T>(usage: Usage, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof AttemptFailure && error.usage === null) throw new AttemptFailure(error.failureCause, error.detail, { cause: error, usage });
    throw error;
  }
}

function toNodes(decided: Decided): Node[] | undefined {
  if (decided.outcome !== "DONE" || !decided.nodes) return undefined;
  return decided.nodes.map((n) => ({ id: n.id, content: n.content, depends_on: n.depends_on, actions: n.actions }));
}

function finalize(claim: Claim, prepared: PreparedStep, parsed: ParsedResult, usage: Usage): JobResult {
  const decided = decideResult(parsed, claim, prepared);
  const result: JobResult = { outcome: decided.outcome, result_md: parsed.markdown, usage };
  if (decided.outcome === "FAILED") {
    // NG11: the agent's own conclusion is final (no retry); its result.md is the report.
    result.failure = { cause: "BLOCKED", detail: `the agent concluded the step cannot be done: ${parsed.markdown.trim().slice(0, 2_000)}` };
    return result;
  }
  const nodes = toNodes(decided);
  if (nodes) result.nodes = nodes;
  if (decided.outcome === "DONE" && decided.stage_result) result.stage_result = decided.stage_result;
  if (decided.outcome === "DONE" && decided.finish_run) result.finish_run = true;
  return result;
}

/**
 * R-5 (W-5): every file a DONE or NO_OP result lists with a checksum must be in the run folder with that checksum, or
 * the result is INVALID_OUTPUT naming the paths (the next attempt can fix them). A question (NEEDS_HUMAN) is not
 * checked, nor the agent's own FAILED, which ends the run with its report (NG11). A failing check itself never fails
 * the step.
 */
async function verifyListedArtifacts(ctx: Pick<WorkerContext, "log">, claim: Claim, prepared: PreparedStep, result: JobResult): Promise<void> {
  if (result.outcome !== "DONE" && result.outcome !== "NO_OP") return;
  // A reference the result copied from its inputs (a synthesis quoting its dependencies) is not this step's output:
  // the file may come from another worker or a later edit, and the pre-step notice already covers it (S3).
  const inherited = new Set(earlierResultRefs(claim, prepared.inputs).map(refKey));
  const own = parseArtifactRefs(result.result_md).filter((ref) => !inherited.has(refKey(ref)));
  const problems = await checkArtifacts(prepared.runFolder.path, own).catch((error: unknown) => {
    ctx.log.warn("artifacts.check_failed", { attempt_id: claim.attempt_id, error });
    return [];
  });
  if (problems.length === 0) return;
  const listed = problems.map((p) => `\`${p.path}\` (${p.problem === "changed" ? "checksum differs" : p.problem})`).join(", ");
  throw new AttemptFailure(
    "INVALID_OUTPUT",
    `result.md lists files the run folder does not hold as listed: ${listed}. List each file you produced with its path relative to the run folder and its SHA-256 taken after its last change.`,
  );
}

/**
 * F1 pilot (spec v2.6.0 D2): log, never reject, a NEEDS_HUMAN question that carries internal scaffolding. Turning it
 * into INVALID_OUTPUT would burn the step's attempts; only the signal names are logged, never the content.
 */
function reportHitlLeak(ctx: WorkerContext, claim: Claim, result: JobResult, paths: { runFolder: string; attemptDir: string }): void {
  if (result.outcome !== "NEEDS_HUMAN") return;
  const signals = hitlLeakSignals(result.result_md, paths);
  if (signals.length === 0) return;
  ctx.log.warn("f1_leak_detected", { attempt_id: claim.attempt_id, stage_id: claim.step.stage_id, step_id: claim.step.step_id, signals });
}

/**
 * The run's session this step goes on in (API 3.2): none for a `fresh` step, in a run folder that was just created
 * (the run's earlier work is not on this worker) or is out of date (the run went on elsewhere since, R-5), or for a
 * session of another workflow version.
 */
export async function sessionToContinue(
  ctx: Pick<WorkerContext, "paths">,
  claim: Claim,
  prepared: Pick<PreparedStep, "runFolder" | "stale">,
  fresh: boolean,
): Promise<RunSession | null> {
  if (fresh || prepared.runFolder.created || prepared.stale === true) return null;
  const session = await readRunSession(ctx.paths.sessions, claim.run.run_id);
  return session !== null && session.workflow_hash === claim.run.workflow_hash ? session : null;
}

/** After a `continue` step ran: the session it ran in becomes the run's session. A `fresh` step leaves it alone. */
export async function recordSession(
  ctx: Pick<WorkerContext, "paths" | "log">,
  claim: Claim,
  continued: RunSession | null,
  run: Pick<ProviderRun, "provider" | "sessionId" | "resumed" | "sessionCostUsd" | "sessionTokens">,
): Promise<void> {
  const runId = claim.run.run_id;
  try {
    if (run.sessionId === null) {
      await clearRunSession(ctx.paths.sessions, runId);
      return;
    }
    const given = run.resumed && continued ? continued.actions : [];
    const actions = [...new Set([...given, ...claim.step.actions])];
    await writeRunSession(ctx.paths.sessions, runId, {
      provider: run.provider,
      session_id: run.sessionId,
      workflow_hash: claim.run.workflow_hash,
      actions,
      ...(run.sessionCostUsd === null ? {} : { cost_usd: run.sessionCostUsd }),
      ...(run.sessionTokens === null ? {} : { tokens: run.sessionTokens }),
    });
  } catch (error) {
    // Only the next step's speed depends on it: that step starts a new session.
    ctx.log.warn("session.record_failed", { attempt_id: claim.attempt_id, error });
  }
}

/** Forget the run's session after it produced an invalid result, so the next step or retry starts a new one. */
async function forgetSession(ctx: Pick<WorkerContext, "paths" | "log">, claim: Claim): Promise<void> {
  ctx.log.info("session.forgotten", { attempt_id: claim.attempt_id, reason: "the resumed session produced an invalid result" });
  await clearRunSession(ctx.paths.sessions, claim.run.run_id).catch((error: unknown) =>
    ctx.log.warn("session.record_failed", { attempt_id: claim.attempt_id, error }),
  );
}

export async function runStepJob(ctx: WorkerContext, claim: Claim, handle: AttemptHandle): Promise<JobResult> {
  const step = claim.step;
  const dirs = attemptDirs(ctx.paths.attempts, claim.attempt_id);
  const deadline = Date.now() + claim.limits.step_timeout_minutes * 60_000;
  const { workflow, stage } = await loadStepWorkflow(ctx, claim, step);
  const inputs = await writeInputs(ctx, claim, dirs, workflow, stage);
  const runFolder = await prepareRunFolder(ctx, claim);
  const stale = await runFolderOutOfDate(ctx, claim, runFolder);
  const artifactProblems = await earlierArtifactProblems(ctx, claim, runFolder, inputs);
  const prepared: PreparedStep = { workflow, stage, runFolder, inputs, stale, artifactProblems };
  try {
    await writePrompt(ctx, claim, dirs, prepared);
    const fresh = declaredStepOf(step, stage)?.session === "fresh";
    const continued = await sessionToContinue(ctx, claim, prepared, fresh);
    if (continued) await writePrompt(ctx, claim, dirs, prepared, { continued: { actionsGiven: new Set(continued.actions) } });
    const live = ctx.live();
    const run = await runProviders(ctx, {
      attemptId: claim.attempt_id,
      providers: live.providers,
      launch: {
        promptPath: dirs.prompt,
        attemptDir: dirs.root,
        workdir: runFolder.path,
        scratchDir: dirs.scratch,
        readableDirs: [dirs.root, ...live.settings.worker.workspaces],
        envUnset: live.settings.worker.env_unset,
        fixture: {
          step_id: step.step_id,
          stage_id: step.stage_id,
          type: step.type,
          workdir: runFolder.path,
          result_path: dirs.result,
          inputs_dir: dirs.inputs,
        },
      },
      models: live.settings.worker.models,
      resultPath: dirs.result,
      deadline,
      signal: handle.signal,
      takeoverPrompt: (failures) => writePrompt(ctx, claim, dirs, prepared, { takeover: failures }),
      ...(continued
        ? {
            resume: {
              provider: continued.provider,
              sessionId: continued.session_id,
              promptPath: dirs.promptContinued,
              ...(continued.cost_usd === undefined ? {} : { sessionCostUsd: continued.cost_usd }),
              ...(continued.tokens === undefined ? {} : { sessionTokens: continued.tokens }),
            },
          }
        : {}),
    });
    const result = await withUsage(run.usage, async () => {
      const finalized = finalize(claim, prepared, await readResult(dirs), run.usage);
      await verifyListedArtifacts(ctx, claim, prepared, finalized);
      return finalized;
    }).catch(async (error: unknown) => {
      // R-3: the session that produced an invalid result is not the run's session: a retry must not resume it.
      if (!fresh && run.resumed) await forgetSession(ctx, claim);
      throw error;
    });
    // Only a result that passed validation makes its session the run's session (R-3).
    if (!fresh) await recordSession(ctx, claim, continued, run);
    // The folder's record takes the earlier work this step saw together with its own, only now that it validated (S4).
    await addRunState(runFolder.path, [...earlierWorkKeys(claim), ...completedWorkKeys(claim, result)]).catch((error: unknown) =>
      ctx.log.warn("run_state.write_failed", { attempt_id: claim.attempt_id, error }),
    );
    reportHitlLeak(ctx, claim, result, { runFolder: runFolder.path, attemptDir: dirs.root });
    return result;
  } finally {
    await touchRunFolder(runFolder.path).catch((error: unknown) => ctx.log.warn("run_folder.touch_failed", { attempt_id: claim.attempt_id, error }));
    // Scratch holds build output and tool caches an agent redirected there (it can reach gigabytes); nothing reads it later.
    await rm(dirs.scratch, { recursive: true, force: true }).catch((error: unknown) =>
      ctx.log.warn("scratch.remove_failed", { attempt_id: claim.attempt_id, error }),
    );
  }
}
