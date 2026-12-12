// Running the agent (K17, K18, O5): a fresh session per provider, in `worker.providers` order, all in the run
// folder. A provider failure moves on to the next usable provider; when every provider failed the attempt is
// FAILED/PROVIDER, except when none of them could run at all (not installed, no login, quota exhausted): then
// the worker cannot do the run and releases it (NG4). The step timeout covers the whole attempt: FAILED/TIMEOUT.
// Cancel, lease loss and shutdown stop the group and surface as the signal's reason.
import { rm } from "node:fs/promises";
import type { Usage } from "../services/ginkgo-client/decode.ts";
import { AttemptFailure, ReleaseRequired } from "../domain/failure.ts";
import type { LaunchInput, ProviderAdapter } from "../services/providers/types.ts";
import { runSupervised } from "../services/supervisor/supervisor.ts";
import type { WorkerContext } from "./context.ts";

export interface ProviderRunInput {
  attemptId: string;
  providers: readonly ProviderAdapter[];
  launch: LaunchInput;
  resultPath: string;
  deadline: number;
  signal: AbortSignal;
}

export interface ProviderRun {
  usage: Usage;
}

export async function runProviders(ctx: Pick<WorkerContext, "paths" | "timings" | "log">, input: ProviderRunInput): Promise<ProviderRun> {
  if (input.providers.length === 0) throw new ReleaseRequired("no usable provider is configured on this worker");
  const errors: string[] = [];
  let unavailable = 0;
  let usage: Usage | null = null;
  for (const [index, provider] of input.providers.entries()) {
    if (index > 0) await rm(input.resultPath, { force: true });
    const remaining = input.deadline - Date.now();
    if (remaining <= 0)
      throw new AttemptFailure("TIMEOUT", `step_timeout_minutes elapsed${errors.length ? ` after provider errors: ${errors.join("; ")}` : ""}`);
    const spec = provider.launch(input.launch);
    ctx.log.info("provider.start", { attempt_id: input.attemptId, provider: provider.name });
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
    if (capture.stopped === "timeout") throw new AttemptFailure("TIMEOUT", `provider ${provider.name} did not finish within step_timeout_minutes`);
    const outcome = provider.parse(capture);
    usage = outcome.usage
      ? { provider: provider.name, ...outcome.usage }
      : { provider: provider.name, model: null, input_tokens: 0, output_tokens: 0, cached_tokens: 0 };
    if (outcome.kind === "ok") return { usage };
    if (outcome.kind === "unavailable") unavailable++;
    ctx.log.warn("provider.failed", { attempt_id: input.attemptId, provider: provider.name, kind: outcome.kind, detail: outcome.detail });
    errors.push(`${provider.name}${outcome.kind === "unavailable" ? " (unavailable)" : ""}: ${outcome.detail}`);
  }
  if (unavailable === input.providers.length) throw new ReleaseRequired(`no configured provider can run on this worker: ${errors.join(" | ")}`);
  throw new AttemptFailure("PROVIDER", `every provider failed: ${errors.join(" | ")}`);
}
