// Claude Code: headless `claude -p` with JSON output. The envelope carries `is_error`, `usage` and `modelUsage`.
import type { Capture } from "../supervisor/supervisor.ts";
import { abnormalExit, captureEnvelope, count, failure, instruction, probeVersion, providerEnv, record } from "./common.ts";
import type { LaunchInput, ProviderAdapter, UsageReport } from "./types.ts";

export function claudeUsage(envelope: Record<string, unknown> | null): UsageReport | null {
  if (!envelope) return null;
  const usage = record(envelope.usage);
  const models = Object.keys(record(envelope.modelUsage));
  return { model: models[0] ?? null, input_tokens: count(usage.input_tokens), output_tokens: count(usage.output_tokens), cached_tokens: count(usage.cache_read_input_tokens) };
}

export function createClaudeAdapter(env: Record<string, string | undefined> = process.env, executable = "claude"): ProviderAdapter {
  return {
    name: "claude",
    probe: () => probeVersion(executable, env),
    launch(input: LaunchInput) {
      const args = ["-p", instruction(input.promptPath), "--output-format", "json", "--permission-mode", "bypassPermissions"];
      for (const dir of input.readableDirs) args.push("--add-dir", dir);
      return { executable, args, cwd: input.workdir, env: providerEnv(env, input) };
    },
    parse(capture: Capture) {
      const envelope = captureEnvelope(capture);
      const usage = claudeUsage(envelope);
      const abnormal = abnormalExit(capture);
      if (abnormal) return failure(abnormal, capture, usage, typeof envelope?.result === "string" ? envelope.result.slice(0, 300) : "");
      if (envelope?.is_error === true) return failure("provider reported an error", capture, usage, String(envelope.result ?? envelope.subtype ?? "").slice(0, 300));
      return { kind: "ok", usage };
    },
  };
}
