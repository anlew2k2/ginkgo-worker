// Codex CLI: headless `codex exec --json` (JSONL events), or `codex exec … resume <id>` to go on in an earlier
// session. Usage is summed over `turn.completed` events; the session id is `thread.started.thread_id`; failures
// arrive as `error` or `turn.failed` events.
import { isRecord } from "../../lib/decode.ts";
import type { Capture } from "../supervisor/supervisor.ts";
import { abnormalExit, count, failure, instruction, probeVersion, providerEnv, record, sessionToken } from "./common.ts";
import type { LaunchInput, ProviderAdapter, UsageReport } from "./types.ts";

export function codexEvents(stdout: string): Record<string, unknown>[] {
  const events: Record<string, unknown>[] = [];
  for (const line of stdout.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const value: unknown = JSON.parse(line);
      if (isRecord(value)) events.push(value);
    } catch {
      // Not an event line.
    }
  }
  return events;
}

export function codexUsage(events: Record<string, unknown>[]): UsageReport | null {
  const turns = events.filter((e) => e.type === "turn.completed").map((e) => record(e.usage));
  if (turns.length === 0) return null;
  let input = 0;
  let output = 0;
  let cached = 0;
  for (const u of turns) {
    const c = count(u.cached_input_tokens);
    input += Math.max(0, count(u.input_tokens) - c);
    output += count(u.output_tokens);
    cached += c;
  }
  return { model: null, input_tokens: input, output_tokens: output, cached_tokens: cached };
}

export function codexSessionId(events: Record<string, unknown>[]): string | null {
  return sessionToken(events.find((e) => e.type === "thread.started")?.thread_id);
}

function eventErrors(events: Record<string, unknown>[]): string[] {
  const messages: string[] = [];
  for (const e of events) {
    if (e.type === "error" && typeof e.message === "string") messages.push(e.message);
    if (e.type === "turn.failed" && isRecord(e.error) && typeof e.error.message === "string") messages.push(e.error.message);
  }
  return messages;
}

export function createCodexAdapter(env: Record<string, string | undefined> = process.env, executable = "codex"): ProviderAdapter {
  return {
    name: "codex",
    probe: () => probeVersion(executable, env),
    launch(input: LaunchInput) {
      const args = ["exec", "--json", "--skip-git-repo-check", "--dangerously-bypass-approvals-and-sandbox", "--cd", input.workdir];
      for (const dir of input.readableDirs) args.push("--add-dir", dir);
      if (input.resumeSessionId !== undefined) args.push("resume", input.resumeSessionId);
      args.push(instruction(input.promptPath));
      return { executable, args, cwd: input.workdir, env: providerEnv(env, input) };
    },
    parse(capture: Capture) {
      const events = codexEvents(capture.stdout);
      const usage = codexUsage(events);
      const abnormal = abnormalExit(capture);
      const errors = eventErrors(events);
      if (abnormal) return failure(abnormal, capture, usage, errors.at(-1) ?? "");
      if (events.some((e) => e.type === "turn.failed")) return failure("turn failed", capture, usage, errors.at(-1) ?? "");
      return { kind: "ok", usage, sessionId: codexSessionId(events) };
    },
  };
}
