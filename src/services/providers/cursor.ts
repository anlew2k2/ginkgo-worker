// Cursor Agent: headless `cursor-agent -p` with JSON output, `--resume <id>` to go on in an earlier session. The
// envelope carries `is_error`, `usage` and `session_id`.
import type { Capture } from "../supervisor/supervisor.ts";
import { abnormalExit, captureEnvelope, count, failure, instruction, probeVersion, providerEnv, record, sessionToken } from "./common.ts";
import type { LaunchInput, ProviderAdapter, UsageReport } from "./types.ts";

export function cursorUsage(envelope: Record<string, unknown> | null): UsageReport | null {
  if (!envelope) return null;
  const usage = record(envelope.usage);
  return {
    model: null,
    input_tokens: count(usage.inputTokens),
    output_tokens: count(usage.outputTokens),
    cached_tokens: count(usage.cacheReadTokens),
    cache_write_tokens: count(usage.cacheWriteTokens),
  };
}

export function createCursorAdapter(env: Record<string, string | undefined> = process.env, executable = "cursor-agent"): ProviderAdapter {
  return {
    name: "cursor",
    probe: () => probeVersion(executable, env),
    launch(input: LaunchInput) {
      const args = ["-p", instruction(input.promptPath), "--output-format", "json", "--force", "--trust", "--workspace", input.workdir];
      for (const dir of input.readableDirs) args.push("--add-dir", dir);
      if (input.resumeSessionId !== undefined) args.push("--resume", input.resumeSessionId);
      return { executable, args, cwd: input.workdir, env: providerEnv(env, input) };
    },
    parse(capture: Capture) {
      const envelope = captureEnvelope(capture);
      const usage = cursorUsage(envelope);
      const abnormal = abnormalExit(capture);
      if (abnormal) return failure(abnormal, capture, usage);
      if (envelope?.is_error === true) return failure("provider reported an error", capture, usage);
      return { kind: "ok", usage, sessionId: sessionToken(envelope?.session_id) };
    },
  };
}
