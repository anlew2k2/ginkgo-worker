// Running the agent (K17, K18, O5): a fresh session per provider, in `worker.providers` order. A provider
// failure moves on to the next usable provider (a code-writing worktree is reset first); when all fail the
// attempt is FAILED/PROVIDER. The step timeout covers the whole attempt: FAILED/TIMEOUT. Cancel, lease loss
// and shutdown stop the group and surface as the signal's reason.
import { rm } from "node:fs/promises";
import type { Usage } from "../client/decode.ts";
import { AttemptFailure } from "../domain/failure.ts";
import { resetWorktree } from "../services/git/repo.ts";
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
  /** Worktree steps: put the worktree back here before a fallback provider runs (branch null: detached). */
  resetTo: { commit: string; branch: string | null } | null;
}

export interface ProviderRun {
  usage: Usage;
}

export async function runProviders(ctx: Pick<WorkerContext, "paths" | "timings" | "log">, input: ProviderRunInput): Promise<ProviderRun> {
  if (input.providers.length === 0) throw new AttemptFailure("PROVIDER", "no usable provider is configured on this worker");
  const errors: string[] = [];
  let usage: Usage | null = null;
  for (const [index, provider] of input.providers.entries()) {
    if (index > 0) {
      await rm(input.resultPath, { force: true });
      if (input.resetTo) await resetWorktree(input.launch.workdir, input.resetTo.commit, input.resetTo.branch);
    }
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
    ctx.log.warn("provider.failed", { attempt_id: input.attemptId, provider: provider.name, detail: outcome.detail });
    errors.push(`${provider.name}: ${outcome.detail}`);
  }
  throw new AttemptFailure("PROVIDER", `every provider failed: ${errors.join(" | ")}`);
}
