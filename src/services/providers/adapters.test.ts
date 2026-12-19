import { describe, expect, it } from "vitest";
import type { Capture } from "../supervisor/supervisor.ts";
import { createClaudeAdapter } from "./claude.ts";
import { createCodexAdapter } from "./codex.ts";
import { createCursorAdapter } from "./cursor.ts";
import { createAntigravityAdapter } from "./antigravity.ts";
import { createFixtureAdapter } from "./fixture.ts";
import { probeProviders } from "./registry.ts";
import type { LaunchInput } from "./types.ts";

const capture = (extra: Partial<Capture>): Capture => ({
  exitCode: 0,
  signal: null,
  stdout: "",
  stderr: "",
  stdoutTruncated: false,
  stderrTruncated: false,
  stopped: null,
  groupExit: "CONFIRMED",
  spawnError: null,
  durationMs: 1,
  ...extra,
});
const input: LaunchInput = { promptPath: "/a/prompt.md", attemptDir: "/a", workdir: "/w", scratchDir: "/a/scratch", readableDirs: ["/a", "/ws"] };
const env = { PATH: "/bin", HOME: "/h", GINKGO_HOME: "/secret", DATABASE_URL: "postgres://x", PGPASSWORD: "p" };

describe("provider adapters", () => {
  it("resume an earlier session (API 3.2) and report the session id their output names", () => {
    const resume: LaunchInput = { ...input, resumeSessionId: "s-1" };
    const instructionText = "Read and follow the Ginkgo instructions in /a/prompt.md. Write result.md exactly as they require.";
    // codex: `resume <id>` is a subcommand after the exec options, the instruction stays last.
    const codexArgs = createCodexAdapter(env).launch(resume).args;
    expect(codexArgs.slice(-3)).toEqual(["resume", "s-1", instructionText]);
    expect(codexArgs).toEqual(expect.arrayContaining(["--json", "--cd", "/w", "--add-dir", "/ws"]));
    expect(createCodexAdapter(env).launch(input).args).not.toContain("resume");
    for (const [adapter, flag] of [
      [createClaudeAdapter(env), "--resume"],
      [createCursorAdapter(env), "--resume"],
      [createAntigravityAdapter(env), "--conversation"],
    ] as const) {
      const args = adapter.launch(resume).args;
      expect(args.slice(args.indexOf(flag), args.indexOf(flag) + 2)).toEqual([flag, "s-1"]);
      expect(adapter.launch(input).args).not.toContain(flag);
    }
    expect(createClaudeAdapter(env).parse(capture({ stdout: JSON.stringify({ is_error: false, session_id: "c-1" }) }))).toMatchObject({ sessionId: "c-1" });
    expect(createCursorAdapter(env).parse(capture({ stdout: JSON.stringify({ is_error: false, session_id: "u-1" }) }))).toMatchObject({ sessionId: "u-1" });
    expect(createAntigravityAdapter(env).parse(capture({ stdout: JSON.stringify({ status: "SUCCESS", conversation_id: "g-1" }) }))).toMatchObject({
      sessionId: "g-1",
    });
    // An id that could pass as an option or carries spaces is not resumed.
    expect(createClaudeAdapter(env).parse(capture({ stdout: JSON.stringify({ is_error: false, session_id: "--x y" }) }))).toMatchObject({ sessionId: null });
  });

  it("pass worker.models as --model, before codex's resume subcommand, and nothing when unset", () => {
    const withModel: LaunchInput = { ...input, model: "auto", resumeSessionId: "s-1" };
    for (const adapter of [createClaudeAdapter(env), createCursorAdapter(env), createAntigravityAdapter(env), createCodexAdapter(env)]) {
      const args = adapter.launch(withModel).args;
      expect(args.slice(args.indexOf("--model"), args.indexOf("--model") + 2)).toEqual(["--model", "auto"]);
      expect(adapter.launch(input).args).not.toContain("--model");
    }
    const codexArgs = createCodexAdapter(env).launch(withModel).args;
    expect(codexArgs.indexOf("--model")).toBeLessThan(codexArgs.indexOf("resume"));
  });

  it("claude: literal argv, cwd at the workdir, scrubbed env, usage from the envelope", () => {
    const claude = createClaudeAdapter(env);
    const spec = claude.launch(input);
    expect(spec.args.slice(0, 2)).toEqual(["-p", "Read and follow the Ginkgo instructions in /a/prompt.md. Write result.md exactly as they require."]);
    expect(spec.args).toEqual(expect.arrayContaining(["--output-format", "json", "--add-dir", "/a", "/ws"]));
    expect(spec.cwd).toBe("/w");
    // No push guard any more (NG2): the agent uses Git as the workflow and task instruct.
    expect(spec.env).toEqual({ PATH: "/bin", HOME: "/h", TMPDIR: "/a/scratch" });
    const envelope = JSON.stringify({
      is_error: false,
      usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 7, cache_creation_input_tokens: 3 },
      modelUsage: { "claude-x": {} },
      total_cost_usd: 0.25,
    });
    expect(claude.parse(capture({ stdout: envelope }))).toEqual({
      kind: "ok",
      usage: { model: "claude-x", input_tokens: 10, output_tokens: 5, cached_tokens: 7, cache_write_tokens: 3, session_cost_usd: 0.25 },
      sessionId: null,
    });
    expect(claude.parse(capture({ stdout: JSON.stringify({ is_error: true, result: "API Error: 500 overloaded" }) }))).toMatchObject({ kind: "error" });
    expect(claude.parse(capture({ exitCode: 1, stderr: "boom" }))).toMatchObject({ kind: "error", detail: expect.stringContaining("exited with 1") });
  });

  it("codex: reports the last turn's thread totals as session totals and treats turn.failed as a provider error", () => {
    const codex = createCodexAdapter(env);
    expect(codex.launch(input).args.at(-1)).toContain("/a/prompt.md");
    const ok = [
      { type: "thread.started", thread_id: "t" },
      { type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 9 } },
      { type: "turn.completed", usage: { input_tokens: 110, cached_input_tokens: 40, output_tokens: 10 } },
    ]
      .map((e) => JSON.stringify(e))
      .join("\n");
    expect(codex.parse(capture({ stdout: ok }))).toEqual({
      kind: "ok",
      usage: { model: null, input_tokens: 70, output_tokens: 10, cached_tokens: 40, session_totals: true },
      sessionId: "t",
    });
    expect(codex.parse(capture({ stdout: JSON.stringify({ type: "turn.failed", error: { message: "rate limit" } }) }))).toMatchObject({
      kind: "error",
      detail: expect.stringContaining("rate limit"),
    });
  });

  it("classifies a missing CLI, a missing login and an exhausted quota as unavailable (NG4)", () => {
    const claude = createClaudeAdapter(env);
    expect(claude.parse(capture({ exitCode: null, spawnError: "spawn claude ENOENT" }))).toMatchObject({ kind: "unavailable" });
    expect(claude.parse(capture({ stdout: JSON.stringify({ is_error: true, result: "Invalid API key · Please run /login" }) }))).toMatchObject({
      kind: "unavailable",
    });
    expect(
      claude.parse(capture({ exitCode: 1, stdout: JSON.stringify({ is_error: true, result: "Claude AI usage limit reached|1760000000" }) })),
    ).toMatchObject({
      kind: "unavailable",
    });
    const codex = createCodexAdapter(env);
    const quota = JSON.stringify({ type: "turn.failed", error: { message: "You've hit your usage limit. Upgrade or try again later." } });
    expect(codex.parse(capture({ stdout: quota }))).toMatchObject({ kind: "unavailable" });
    expect(createAntigravityAdapter(env).parse(capture({ exitCode: 1, stderr: "Error: not logged in" }))).toMatchObject({ kind: "unavailable" });
    // Claude Code's plan limit message, seen in a real lab run (exit 1, JSON envelope with is_error).
    expect(
      claude.parse(capture({ exitCode: 1, stdout: JSON.stringify({ is_error: true, result: "You've hit your 5-hour limit · resets 6:20am (Asia/Saigon)" }) })),
    ).toMatchObject({
      kind: "unavailable",
    });
    expect(claude.parse(capture({ exitCode: 1, stdout: JSON.stringify({ is_error: true, result: "You've hit your weekly limit" }) }))).toMatchObject({
      kind: "unavailable",
    });
    expect(
      createCursorAdapter(env).parse(
        capture({
          exitCode: 1,
          stderr: "Error: Increase limits for faster responses: You're out of usage. Switch to Auto, or ask your admin to increase your limit to continue.",
        }),
      ),
    ).toMatchObject({ kind: "unavailable" });
    expect(
      createAntigravityAdapter(env).parse(
        capture({
          exitCode: 1,
          stdout: JSON.stringify({ status: "ERROR", error: "Five Hour Limit Remaining 0% · usage limit reached" }),
        }),
      ),
    ).toMatchObject({ kind: "unavailable" });
  });

  it("cursor and antigravity classify envelopes", () => {
    expect(createCursorAdapter(env).parse(capture({ stdout: JSON.stringify({ is_error: false, usage: { inputTokens: 3, outputTokens: 2 } }) }))).toMatchObject({
      kind: "ok",
      usage: { input_tokens: 3 },
    });
    expect(createAntigravityAdapter(env).parse(capture({ stdout: JSON.stringify({ status: "ERROR" }) }))).toMatchObject({ kind: "error" });
  });

  it("R-2 AC4: cursor's out-of-usage text in the JSON envelope (stdout) is unavailable, with or without a non-zero exit", () => {
    const outOfUsage = "You're out of usage. Switch to Auto, or ask your admin to increase your limit to continue.";
    const envelope = JSON.stringify({ type: "result", subtype: "error", is_error: true, result: outOfUsage });
    expect(createCursorAdapter(env).parse(capture({ stdout: envelope }))).toMatchObject({ kind: "unavailable" });
    expect(createCursorAdapter(env).parse(capture({ exitCode: 1, stdout: envelope }))).toMatchObject({ kind: "unavailable" });
    const ordinary = JSON.stringify({ type: "result", is_error: true, result: "the tests failed" });
    expect(createCursorAdapter(env).parse(capture({ stdout: ordinary }))).toMatchObject({ kind: "error" });
  });

  it("enables the fixture provider only with GINKGO_FIXTURE_AGENTS=1", async () => {
    const off = await probeProviders(["fixture"], () => createFixtureAdapter({}));
    expect(off.usable).toEqual([]);
    expect(off.unusable[0]?.reason).toContain("GINKGO_FIXTURE_AGENTS=1");
    const on = await probeProviders(["fixture"], () => createFixtureAdapter({ GINKGO_FIXTURE_AGENTS: "1" }));
    expect(on.usable.map((p) => p.adapter.name)).toEqual(["fixture"]);
  });

  it("reports a missing CLI as unusable", async () => {
    const report = await probeProviders(["claude"], () => createClaudeAdapter(env, "ginkgo-no-such-cli"));
    expect(report.usable).toEqual([]);
    expect(report.unusable[0]?.name).toBe("claude");
  });
});
