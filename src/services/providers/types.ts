// Provider adapter contract. An adapter builds a literal argv for a new session, or one that resumes an earlier
// session of the run (API 3.2), and classifies the captured output. The agent's decision is not in the output: it is result.md in the attempt directory (A2).
import type { Capture } from "../supervisor/supervisor.ts";

export interface LaunchInput {
  /** Absolute path of prompt.md. */
  promptPath: string;
  attemptDir: string;
  /** The working directory: the run folder (NG5). */
  workdir: string;
  scratchDir: string;
  /** Directories the agent may use besides its working directory (attempt directory, workspaces to read). */
  readableDirs: readonly string[];
  /** Resume this provider session instead of starting a new one. */
  resumeSessionId?: string;
  /** Variables removed from the provider's environment (`worker.env_unset`). */
  envUnset?: readonly string[];
  /** Model for this provider (`worker.models`); the provider's default when absent. */
  model?: string;
  /** Fixture provider only: what the scripted agent needs to know about the step. */
  fixture?: FixtureStepInfo;
}

export interface FixtureStepInfo {
  step_id: string;
  stage_id: string;
  type: "plan" | "task" | "synthesis";
  workdir: string;
  result_path: string;
  inputs_dir: string;
}

export interface LaunchSpec {
  executable: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
}

export interface UsageReport {
  model: string | null;
  input_tokens: number;
  output_tokens: number;
  cached_tokens: number;
  /** Prompt-cache writes, when the provider reports them (billed above plain input). */
  cache_write_tokens?: number;
  /**
   * The cost of the provider session so far as the provider reports it, in US dollars. Claude Code reports the whole
   * session's cost on a resumed session, not the invocation's, so the worker turns it into the invocation's cost.
   */
  session_cost_usd?: number;
  /**
   * True when the token counts are the provider session's totals so far, not the invocation's: Codex reports thread
   * totals on `turn.completed`, so a resumed invocation repeats every earlier turn. The worker subtracts the totals
   * recorded after the session's previous step.
   */
  session_totals?: boolean;
}

/**
 * "ok": the provider ran to completion (its result.md is then validated); "error": the session failed (K17 fallback);
 * "unavailable": the provider cannot run here now (not installed, no login, quota exhausted). When every provider
 * is unavailable the worker releases the run instead of failing the attempt (NG4).
 */
export type ProviderOutcome =
  | { kind: "ok"; usage: UsageReport | null; /** The provider's session id, when its output names one. */ sessionId: string | null }
  | { kind: "error"; detail: string; usage: UsageReport | null }
  | { kind: "unavailable"; detail: string; usage: UsageReport | null };

export interface ProviderAdapter {
  readonly name: string;
  /** `<cli> --version`; throws when the provider is not usable on this machine. */
  probe(): Promise<string>;
  launch(input: LaunchInput): LaunchSpec;
  parse(capture: Capture): ProviderOutcome;
}
