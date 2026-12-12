// Provider adapter contract. An adapter builds a literal argv for one fresh session (K18) and classifies the
// captured output. The agent's decision is not in the output: it is result.md in the attempt directory (A2).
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
}

/**
 * "ok": the provider ran to completion (its result.md is then validated); "error": the session failed (K17 fallback);
 * "unavailable": the provider cannot run here now (not installed, no login, quota exhausted). When every provider
 * is unavailable the worker releases the run instead of failing the attempt (NG4).
 */
export type ProviderOutcome =
  | { kind: "ok"; usage: UsageReport | null }
  | { kind: "error"; detail: string; usage: UsageReport | null }
  | { kind: "unavailable"; detail: string; usage: UsageReport | null };

export interface ProviderAdapter {
  readonly name: string;
  /** `<cli> --version`; throws when the provider is not usable on this machine. */
  probe(): Promise<string>;
  launch(input: LaunchInput): LaunchSpec;
  parse(capture: Capture): ProviderOutcome;
}
