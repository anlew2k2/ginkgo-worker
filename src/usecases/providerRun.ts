// Running the agent (K17, K18, O5): when the step continues the run's session (API 3.2) and that provider can run
// here, it first resumes that session with the shorter continuation prompt; should the resume fail, or without a
// session to continue, a new session per provider, in `worker.providers` order, all in the run folder. A provider failure moves on to the next usable provider; when every provider failed the attempt is
// FAILED/PROVIDER, except when none of them could run at all (not installed, no login, quota exhausted): then
// the worker cannot do the run and releases it (NG4). The step timeout covers the whole attempt: FAILED/TIMEOUT.
// Cancel, lease loss and shutdown stop the group and surface as the signal's reason. A new session that takes over
// from one that worked in the run folder and failed gets the takeover prompt, which names the failed session (R-3).
import { rm } from "node:fs/promises";
import type { Usage } from "../services/ginkgo-client/decode.ts";
import { AttemptFailure, ReleaseRequired } from "../domain/failure.ts";
import type { TakeoverFailure } from "../services/prompt/assemble.ts";
import type { LaunchInput, ProviderAdapter, ProviderOutcome, UsageReport } from "../services/providers/types.ts";
import { saveCooldowns } from "../services/cooldownStore.ts";
import type { SessionTokens } from "../services/runSession.ts";
import { runSupervised } from "../services/supervisor/supervisor.ts";
import type { WorkerContext } from "./context.ts";

export interface ProviderRunInput {
  attemptId: string;
  providers: readonly ProviderAdapter[];
  launch: LaunchInput;
  /** `worker.models`: the model each provider is launched with, when set. */
  models?: Readonly<Partial<Record<string, string>>>;
  resultPath: string;
  deadline: number;
  signal: AbortSignal;
  /** The run's session to go on in, with the prompt written for it and the session's cost before this step, if known. */
  resume?: { provider: string; sessionId: string; promptPath: string } & SessionBaseline;
  /**
   * Write the prompt for a session that takes over after sessions that ran in the run folder and failed earlier in
   * this attempt (R-3); returns its path. Without it, the takeover gets the step's prompt unchanged.
   */
  takeoverPrompt?: (failures: readonly TakeoverFailure[]) => Promise<string>;
}

/** What the run's session had spent before this step, as last reported, to turn session totals into the step's own. */
export interface SessionBaseline {
  sessionCostUsd?: number;
  sessionTokens?: SessionTokens;
}

export interface ProviderRun {
  usage: Usage;
  provider: string;
  /** The provider session the step ran in, when the provider named one. */
  sessionId: string | null;
  /** True when the step went on in the run's session. */
  resumed: boolean;
  /** The provider session's cost so far, as reported, when the provider reports one. */
  sessionCostUsd: number | null;
  /** The provider session's token totals so far, when the provider reports totals (Codex). */
  sessionTokens: SessionTokens | null;
}

type Ctx = Pick<WorkerContext, "paths" | "timings" | "log" | "cooldowns">;

/** One invocation's outcome, how long it ran and whether its process started at all. */
interface Invocation {
  outcome: ProviderOutcome;
  durationMs: number;
  started: boolean;
}

async function runOne(
  ctx: Ctx,
  input: ProviderRunInput,
  provider: ProviderAdapter,
  launch: LaunchInput,
  errors: readonly string[],
  spent: Spent,
): Promise<Invocation> {
  const remaining = input.deadline - Date.now();
  if (remaining <= 0)
    throw new AttemptFailure("TIMEOUT", `step_timeout_minutes elapsed${errors.length ? ` after provider errors: ${errors.join("; ")}` : ""}`, {
      usage: spent.usage,
    });
  const model = input.models?.[provider.name];
  const spec = provider.launch(model === undefined ? launch : { ...launch, model });
  ctx.log.info("provider.start", {
    attempt_id: input.attemptId,
    provider: provider.name,
    ...(model === undefined ? {} : { model }),
    ...(launch.resumeSessionId ? { resumed: true } : {}),
  });
  const capture = await runSupervised(
    { key: input.attemptId, label: provider.name, executable: spec.executable, args: spec.args, cwd: spec.cwd, env: spec.env, timeoutMs: remaining },
    {
      journalDir: ctx.paths.journal,
      graceMs: ctx.timings.stopGraceMs,
      stdoutCap: ctx.timings.captureBytes,
      stderrCap: ctx.timings.captureBytes,
      signal: input.signal,
    },
  );
  if (capture.stopped === "aborted") throw input.signal.reason;
  if (capture.stopped === "timeout")
    throw new AttemptFailure("TIMEOUT", `provider ${provider.name} did not finish within step_timeout_minutes`, { usage: spent.usage });
  return { outcome: provider.parse(capture), durationMs: capture.durationMs, started: capture.spawnError === null };
}

/**
 * A failed invocation that worked in the run folder, which whoever takes over must check: its process started, and
 * it failed as an ordinary error, or it hit its quota after it had produced output. Null otherwise.
 */
function takeoverFailure(provider: ProviderAdapter, invocation: Invocation, resumed: boolean): TakeoverFailure | null {
  const { outcome } = invocation;
  if (!invocation.started || outcome.kind === "ok") return null;
  if (outcome.kind === "unavailable" && (outcome.usage?.output_tokens ?? 0) === 0) return null;
  return { provider: provider.name, resumed, durationMs: invocation.durationMs, detail: outcome.detail };
}

/**
 * The attempt's usage over every provider invocation so far (API 3.3): token counts and cost add up, so a failed
 * resume or a fallback is counted; `provider` and `model` name the last invocation.
 */
export function addUsage(total: Usage | null, provider: string, outcome: ProviderOutcome, costOfInvocation?: number): Usage {
  const report = outcome.usage;
  const cost = (total?.cost_usd ?? 0) + (costOfInvocation ?? 0);
  const anyCost = total?.cost_usd !== undefined || costOfInvocation !== undefined;
  return {
    provider,
    model: report?.model ?? null,
    input_tokens: (total?.input_tokens ?? 0) + (report?.input_tokens ?? 0),
    output_tokens: (total?.output_tokens ?? 0) + (report?.output_tokens ?? 0),
    cached_tokens: (total?.cached_tokens ?? 0) + (report?.cached_tokens ?? 0),
    cache_write_tokens: (total?.cache_write_tokens ?? 0) + (report?.cache_write_tokens ?? 0),
    ...(anyCost ? { cost_usd: Math.round(cost * 1e6) / 1e6 } : {}),
    invocations: (total?.invocations ?? 0) + 1,
  };
}

/**
 * The invocation's own cost from the session cost the provider reported: all of it for a new session; for a resumed
 * one, the growth since the cost recorded before it, or unknown without that record.
 */
export function invocationCost(outcome: ProviderOutcome, resumedFrom: SessionBaseline | null): number | undefined {
  const sessionCost = outcome.usage?.session_cost_usd;
  if (sessionCost === undefined) return undefined;
  if (resumedFrom === null) return sessionCost;
  if (resumedFrom.sessionCostUsd === undefined) return undefined;
  return Math.max(0, sessionCost - resumedFrom.sessionCostUsd);
}

/**
 * The invocation's own token counts: a provider that reports session totals (Codex) repeats earlier turns on a
 * resumed session, so the totals recorded before it are subtracted; without that record they are kept as reported.
 */
export function invocationTokens(outcome: ProviderOutcome, resumedFrom: SessionBaseline | null): ProviderOutcome {
  const report = outcome.usage;
  const before = resumedFrom?.sessionTokens;
  if (!report?.session_totals || before === undefined) return outcome;
  const own: UsageReport = {
    ...report,
    input_tokens: Math.max(0, report.input_tokens - before.input_tokens),
    output_tokens: Math.max(0, report.output_tokens - before.output_tokens),
    cached_tokens: Math.max(0, report.cached_tokens - before.cached_tokens),
  };
  return { ...outcome, usage: own };
}

/** The session's token totals after the invocation, when the provider reports totals. */
function sessionTokensOf(outcome: ProviderOutcome): SessionTokens | null {
  const report = outcome.usage;
  if (!report?.session_totals) return null;
  return { input_tokens: report.input_tokens, output_tokens: report.output_tokens, cached_tokens: report.cached_tokens };
}

/** Usage spent by the attempt's provider invocations so far, and the failed ones that worked in the run folder. */
interface Spent {
  usage: Usage | null;
  ranAndFailed: TakeoverFailure[];
}

/**
 * Go on in the run's session; null when it cannot (provider not usable here, or the resumed session failed). A
 * provider that answered `unavailable` is added to `unavailable`, so the attempt does not launch it again.
 */
async function resumeRun(ctx: Ctx, input: ProviderRunInput, errors: string[], spent: Spent, unavailable: Set<string>): Promise<ProviderRun | null> {
  const resume = input.resume;
  if (!resume) return null;
  const provider = input.providers.find((p) => p.name === resume.provider);
  if (!provider) {
    ctx.log.info("session.not_resumed", { attempt_id: input.attemptId, provider: resume.provider, reason: "provider not usable on this worker" });
    return null;
  }
  const invocation = await runOne(ctx, input, provider, { ...input.launch, promptPath: resume.promptPath, resumeSessionId: resume.sessionId }, errors, spent);
  const outcome = invocation.outcome;
  spent.usage = addUsage(spent.usage, provider.name, invocationTokens(outcome, resume), invocationCost(outcome, resume));
  await coolDown(ctx, provider, outcome);
  if (outcome.kind === "unavailable") unavailable.add(provider.name);
  if (outcome.kind === "ok") ctx.cooldowns?.succeeded(provider.name);
  if (outcome.kind === "ok")
    return {
      usage: spent.usage,
      provider: provider.name,
      sessionId: outcome.sessionId ?? resume.sessionId,
      resumed: true,
      sessionCostUsd: outcome.usage?.session_cost_usd ?? null,
      sessionTokens: sessionTokensOf(outcome),
    };
  ctx.log.warn("session.resume_failed", { attempt_id: input.attemptId, provider: provider.name, kind: outcome.kind, detail: outcome.detail });
  const ran = takeoverFailure(provider, invocation, true);
  if (ran) spent.ranAndFailed.push(ran);
  errors.push(`${provider.name} (resumed session): ${outcome.detail}`);
  await rm(input.resultPath, { force: true });
  return null;
}

/** Note an unavailable provider's cooldown, so later attempts (also after a restart) skip it until its reset. */
async function coolDown(ctx: Ctx, provider: ProviderAdapter, outcome: ProviderOutcome): Promise<void> {
  if (outcome.kind !== "unavailable" || !ctx.cooldowns) return;
  const until = ctx.cooldowns.mark(provider.name, outcome.detail);
  ctx.log.warn("provider.cooling_down", { provider: provider.name, until: new Date(until).toISOString() });
  await saveCooldowns(ctx.paths.cooldowns, ctx.cooldowns).catch((error: unknown) => ctx.log.warn("cooldowns.save_failed", { error }));
}

/** The launch of a new session: after sessions that worked in the run folder and failed, with the takeover prompt. */
async function launchFor(input: ProviderRunInput, spent: Spent): Promise<LaunchInput> {
  if (spent.ranAndFailed.length === 0 || !input.takeoverPrompt) return input.launch;
  return { ...input.launch, promptPath: await input.takeoverPrompt(spent.ranAndFailed) };
}

export async function runProviders(ctx: Ctx, input: ProviderRunInput): Promise<ProviderRun> {
  if (input.providers.length === 0) throw new ReleaseRequired("no usable provider is configured on this worker");
  const cooling = ctx.cooldowns?.allCoolingUntil(input.providers.map((p) => p.name)) ?? null;
  if (cooling !== null) throw new ReleaseRequired(`every configured provider is out of use until ${new Date(cooling).toISOString()} (quota or usage limit)`);
  const usable = (p: ProviderAdapter) => (ctx.cooldowns?.until(p.name) ?? null) === null;
  const errors: string[] = [];
  const spent: Spent = { usage: null, ranAndFailed: [] };
  const unavailableNow = new Set<string>();
  // A cooling provider is left out, so its session is not resumed either.
  const resumed = await resumeRun(ctx, { ...input, providers: input.providers.filter(usable) }, errors, spent, unavailableNow);
  if (resumed) return resumed;
  // A resumed session that answered `unavailable` (quota) put its provider out of use: it is not launched again.
  const providers = input.providers.filter((p) => usable(p) && !unavailableNow.has(p.name));
  let unavailable = input.providers.length - providers.length;
  for (const [index, provider] of providers.entries()) {
    if (index > 0) await rm(input.resultPath, { force: true });
    const invocation = await runOne(ctx, input, provider, await launchFor(input, spent), errors, spent);
    const outcome = invocation.outcome;
    spent.usage = addUsage(spent.usage, provider.name, outcome, invocationCost(outcome, null));
    if (outcome.kind === "ok") ctx.cooldowns?.succeeded(provider.name);
    if (outcome.kind === "ok")
      return {
        usage: spent.usage,
        provider: provider.name,
        sessionId: outcome.sessionId,
        resumed: false,
        sessionCostUsd: outcome.usage?.session_cost_usd ?? null,
        sessionTokens: sessionTokensOf(outcome),
      };
    if (outcome.kind === "unavailable") unavailable++;
    await coolDown(ctx, provider, outcome);
    ctx.log.warn("provider.failed", { attempt_id: input.attemptId, provider: provider.name, kind: outcome.kind, detail: outcome.detail });
    const ran = takeoverFailure(provider, invocation, false);
    if (ran) spent.ranAndFailed.push(ran);
    errors.push(`${provider.name}${outcome.kind === "unavailable" ? " (unavailable)" : ""}: ${outcome.detail}`);
  }
  if (unavailable === input.providers.length) throw new ReleaseRequired(`no configured provider can run on this worker: ${errors.join(" | ")}`);
  throw new AttemptFailure("PROVIDER", `every provider failed: ${errors.join(" | ")}`, { usage: spent.usage });
}
