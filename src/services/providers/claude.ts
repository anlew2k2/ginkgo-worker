// Claude Code: headless `claude -p` with JSON output, `--resume <id>` to go on in an earlier session. The envelope
// carries `is_error`, `usage`, `modelUsage` and `session_id`.
import type { Capture } from "../supervisor/supervisor.ts";
import { abnormalExit, captureEnvelope, count, failure, instruction, probeVersion, providerEnv, record, sessionToken } from "./common.ts";
import type { LaunchInput, ProviderAdapter, UsageReport } from "./types.ts";

/** The provider's own error text, when it gave one as a string. */
function errorText(...candidates: unknown[]): string {
  const text = candidates.find((c): c is string => typeof c === "string");
  return (text ?? "").slice(0, 300);
}

export function claudeUsage(envelope: Record<string, unknown> | null): UsageReport | null {
  if (!envelope) return null;
  const usage = record(envelope.usage);
  const models = Object.keys(record(envelope.modelUsage));
  return {
    model: models[0] ?? null,
    input_tokens: count(usage.input_tokens),
    output_tokens: count(usage.output_tokens),
    cached_tokens: count(usage.cache_read_input_tokens),
    cache_write_tokens: count(usage.cache_creation_input_tokens),
    ...(typeof envelope.total_cost_usd === "number" && envelope.total_cost_usd >= 0 ? { session_cost_usd: envelope.total_cost_usd } : {}),
  };
}

export function createClaudeAdapter(env: Record<string, string | undefined> = process.env, executable = "claude"): ProviderAdapter {
  return {
    name: "claude",
    probe: () => probeVersion(executable, env),
    launch(input: LaunchInput) {
      const args = ["-p", instruction(input.promptPath), "--output-format", "json", "--permission-mode", "bypassPermissions"];
      for (const dir of input.readableDirs) args.push("--add-dir", dir);
      if (input.model !== undefined) args.push("--model", input.model);
      if (input.resumeSessionId !== undefined) args.push("--resume", input.resumeSessionId);
      return { executable, args, cwd: input.workdir, env: providerEnv(env, input) };
    },
    parse(capture: Capture) {
      const envelope = captureEnvelope(capture);
      const usage = claudeUsage(envelope);
      const abnormal = abnormalExit(capture);
      if (abnormal) return failure(abnormal, capture, usage, typeof envelope?.result === "string" ? envelope.result.slice(0, 300) : "");
      if (envelope?.is_error === true) return failure("provider reported an error", capture, usage, errorText(envelope.result, envelope.subtype));
      return { kind: "ok", usage, sessionId: sessionToken(envelope?.session_id) };
    },
  };
}
