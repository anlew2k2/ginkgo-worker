// Antigravity: headless `agy -p` with JSON output, `--conversation <id>` to go on in an earlier conversation. The
// envelope carries `status`, `usage` and `conversation_id`.
import type { Capture } from "../supervisor/supervisor.ts";
import { abnormalExit, captureEnvelope, count, failure, instruction, probeVersion, providerEnv, record, sessionToken } from "./common.ts";
import type { LaunchInput, ProviderAdapter, UsageReport } from "./types.ts";

export function antigravityUsage(envelope: Record<string, unknown> | null): UsageReport | null {
  if (!envelope) return null;
  const usage = record(envelope.usage);
  return {
    model: typeof envelope.model === "string" ? envelope.model : null,
    input_tokens: count(usage.input_tokens),
    output_tokens: count(usage.output_tokens),
    cached_tokens: count(usage.cache_read_tokens),
  };
}

export function createAntigravityAdapter(env: Record<string, string | undefined> = process.env, executable = "agy"): ProviderAdapter {
  return {
    name: "antigravity",
    probe: () => probeVersion(executable, env),
    launch(input: LaunchInput) {
      const args = ["-p", instruction(input.promptPath), "--output-format", "json", "--dangerously-skip-permissions"];
      for (const dir of input.readableDirs) args.push("--add-dir", dir);
      if (input.model !== undefined) args.push("--model", input.model);
      if (input.resumeSessionId !== undefined) args.push("--conversation", input.resumeSessionId);
      return { executable, args, cwd: input.workdir, env: providerEnv(env, input) };
    },
    parse(capture: Capture) {
      const envelope = captureEnvelope(capture);
      const usage = antigravityUsage(envelope);
      const errorText = [envelope?.error, envelope?.message].find((v): v is string => typeof v === "string")?.slice(0, 300) ?? "";
      const abnormal = abnormalExit(capture);
      if (abnormal) return failure(abnormal, capture, usage, errorText);
      if (envelope !== null && envelope.status !== undefined && envelope.status !== "SUCCESS")
        return failure(`status ${typeof envelope.status === "string" ? envelope.status : JSON.stringify(envelope.status)}`, capture, usage, errorText);
      return { kind: "ok", usage, sessionId: sessionToken(envelope?.conversation_id) };
    },
  };
}
