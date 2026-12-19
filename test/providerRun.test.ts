// Provider fallback (K17), release when no provider can run (NG4) and the step timeout (O5) through the real supervisor.
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolvePaths } from "../src/config/paths.ts";
import { Cooldowns } from "../src/domain/cooldown.ts";
import { AttemptFailure, ReleaseRequired } from "../src/domain/failure.ts";
import { silentLogger } from "../src/lib/log.ts";
import { loadCooldowns } from "../src/services/cooldownStore.ts";
import type { Capture } from "../src/services/supervisor/supervisor.ts";
import { createCursorAdapter } from "../src/services/providers/cursor.ts";
import type { ProviderAdapter } from "../src/services/providers/types.ts";
import { DEFAULT_TIMINGS, type WorkerContext } from "../src/usecases/context.ts";
import { invocationCost, invocationTokens, runProviders } from "../src/usecases/providerRun.ts";

// Codex usage as reported: thread totals (measured on codex-cli 0.177, three identical turns in one thread).
function codexTotals(input: number, cached: number, output: number) {
  return {
    kind: "ok" as const,
    sessionId: "t",
    usage: { model: null, input_tokens: input - cached, output_tokens: output, cached_tokens: cached, session_totals: true },
  };
}

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ginkgo-prov-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

function shellAdapter(name: string, script: string, unavailableExit = 69): ProviderAdapter {
  return {
    name,
    probe: async () => "1.0.0",
    launch: (input) => ({
      executable: "/bin/sh",
      args: ["-c", script],
      cwd: input.workdir,
      env: {
        PATH: process.env.PATH ?? "/bin",
        RESULT: join(input.attemptDir, "result.md"),
        PROMPT: input.promptPath,
        RESUME: input.resumeSessionId ?? "",
      },
    }),
    parse: (c: Capture) =>
      c.exitCode === 0
        ? { kind: "ok", usage: { model: name, input_tokens: 1, output_tokens: 1, cached_tokens: 0 }, sessionId: c.stdout.trim() || null }
        : {
            kind: c.exitCode === unavailableExit ? "unavailable" : "error",
            detail: `exit ${String(c.exitCode)}`,
            // A failed session still spent tokens, like a provider error after some turns.
            usage: { model: name, input_tokens: 5, output_tokens: 2, cached_tokens: 3, cache_write_tokens: 4, session_cost_usd: 0.5 },
          },
  };
}

function ctx(): Pick<WorkerContext, "paths" | "timings" | "log"> {
  return { paths: resolvePaths({ GINKGO_HOME: dir }), timings: { ...DEFAULT_TIMINGS, stopGraceMs: 200 }, log: silentLogger };
}

function run(
  providers: ProviderAdapter[],
  deadlineMs = 10_000,
  signal = new AbortController().signal,
  resume?: { provider: string; sessionId: string; promptPath: string },
) {
  return runProviders(ctx(), {
    ...(resume ? { resume } : {}),
    attemptId: "0193f000-0000-7000-8000-0000000000aa",
    providers,
    launch: { promptPath: join(dir, "prompt.md"), attemptDir: dir, workdir: dir, scratchDir: dir, readableDirs: [] },
    resultPath: join(dir, "result.md"),
    deadline: Date.now() + deadlineMs,
    signal,
  });
}

const ok = (session_cost_usd: number) =>
  ({ kind: "ok", sessionId: "s", usage: { model: null, input_tokens: 0, output_tokens: 0, cached_tokens: 0, session_cost_usd } }) as const;

const coolingInput = (providers: ProviderAdapter[]) => ({
  attemptId: "0193f000-0000-7000-8000-0000000000ab",
  providers,
  launch: { promptPath: join(dir, "prompt.md"), attemptDir: dir, workdir: dir, scratchDir: dir, readableDirs: [] },
  resultPath: join(dir, "result.md"),
  deadline: Date.now() + 10_000,
  signal: new AbortController().signal,
});

describe("provider run", () => {
  it("falls back to the next provider on a provider error, with a fresh result file", async () => {
    const first = shellAdapter("claude", 'echo partial > "$RESULT"; exit 2');
    const second = shellAdapter("codex", 'test ! -e "$RESULT" && echo done > "$RESULT"');
    const result = await run([first, second]);
    expect(result.usage).toMatchObject({ provider: "codex", model: "codex" });
    expect(await readFile(join(dir, "result.md"), "utf8")).toBe("done\n");
  });

  it("counts every invocation's usage, the failed ones too (API 3.3)", async () => {
    const result = await run([shellAdapter("claude", "exit 2"), shellAdapter("codex", 'echo done > "$RESULT"')]);
    expect(result.usage).toEqual({
      provider: "codex",
      model: "codex",
      input_tokens: 6,
      output_tokens: 3,
      cached_tokens: 3,
      cache_write_tokens: 4,
      cost_usd: 0.5,
      invocations: 2,
    });
    const failed = await run([shellAdapter("claude", "exit 2"), shellAdapter("codex", "exit 3")]).catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(AttemptFailure);
    expect(failed).toMatchObject({ failureCause: "PROVIDER", usage: { input_tokens: 10, invocations: 2, cost_usd: 1 } });
  });

  it("turns a resumed session's cumulative cost into the invocation's cost", () => {
    expect(invocationCost(ok(2), null)).toBe(2);
    expect(invocationCost(ok(2.5), { sessionCostUsd: 2 })).toBe(0.5);
    expect(invocationCost(ok(2.5), {})).toBeUndefined();
    expect(invocationCost({ kind: "error", detail: "x", usage: null }, null)).toBeUndefined();
  });

  it("turns a resumed session's token totals into the invocation's tokens (Codex)", () => {
    const second = invocationTokens(codexTotals(32580, 27670, 10), { sessionTokens: { input_tokens: 4889, output_tokens: 5, cached_tokens: 11392 } });
    expect(second.usage).toMatchObject({ input_tokens: 21, output_tokens: 5, cached_tokens: 16278 });
    const first = codexTotals(16281, 11392, 5);
    expect(invocationTokens(first, null)).toBe(first);
    expect(invocationTokens(first, {})).toBe(first);
    const perInvocation = { kind: "ok" as const, sessionId: "c", usage: { model: null, input_tokens: 9, output_tokens: 1, cached_tokens: 0 } };
    expect(invocationTokens(perInvocation, { sessionTokens: { input_tokens: 5, output_tokens: 1, cached_tokens: 0 } })).toBe(perInvocation);
  });

  it("skips a provider cooling down after a quota error, and releases while every provider is cooling", async () => {
    const cooldowns = new Cooldowns();
    const withCooldowns = { ...ctx(), cooldowns };
    const claude = shellAdapter("claude", "exit 69");
    const codex = shellAdapter("codex", 'echo done > "$RESULT"');
    expect((await runProviders(withCooldowns, coolingInput([claude, codex]))).provider).toBe("codex");
    expect(cooldowns.until("claude")).not.toBeNull();
    const second = await runProviders(withCooldowns, coolingInput([claude, codex]));
    expect(second.usage.invocations).toBe(1);
    cooldowns.mark("codex", "quota");
    await expect(runProviders(withCooldowns, coolingInput([claude, codex]))).rejects.toBeInstanceOf(ReleaseRequired);
  });

  it("R-2 AC2: saves a cooldown under data/, so a restarted worker still skips the provider", async () => {
    const cooldowns = new Cooldowns();
    await runProviders({ ...ctx(), cooldowns }, coolingInput([shellAdapter("claude", "exit 69"), shellAdapter("codex", 'echo done > "$RESULT"')]));
    const path = resolvePaths({ GINKGO_HOME: dir }).cooldowns;
    expect(path.startsWith(join(dir, "data"))).toBe(true);
    const restarted = new Cooldowns();
    await loadCooldowns(path, restarted, silentLogger);
    expect(restarted.until("claude")).toBe(cooldowns.until("claude"));
    expect(restarted.until("codex")).toBeNull();
  });

  it("R-2 AC3: does not relaunch the provider whose resumed session came back unavailable", async () => {
    const launches: string[] = [];
    const codex = shellAdapter("codex", 'if [ -n "$RESUME" ]; then exit 69; fi; echo done > "$RESULT"');
    const counting = {
      ...codex,
      launch: (input: Parameters<ProviderAdapter["launch"]>[0]) => (launches.push(`codex:${input.resumeSessionId ?? "new"}`), codex.launch(input)),
    };
    const resume = { provider: "codex", sessionId: "s-1", promptPath: "/p/continued.md" };
    const next = await run([counting, shellAdapter("claude", 'echo done > "$RESULT"')], 10_000, undefined, resume);
    expect(next.provider).toBe("claude");
    expect(launches).toEqual(["codex:s-1"]);
    // Alone, it is not relaunched either: nothing else can run, so the run is released.
    await expect(run([counting], 10_000, undefined, resume)).rejects.toBeInstanceOf(ReleaseRequired);
    expect(launches).toEqual(["codex:s-1", "codex:s-1"]);
    // With cooldowns, the same holds (the re-filter after the resume).
    const withCooldowns = { ...ctx(), cooldowns: new Cooldowns() };
    await expect(runProviders(withCooldowns, { ...coolingInput([counting]), resume })).rejects.toBeInstanceOf(ReleaseRequired);
    expect(launches).toEqual(["codex:s-1", "codex:s-1", "codex:s-1"]);
  });

  it("goes on in the run's session with the continuation prompt (API 3.2)", async () => {
    const codex = shellAdapter("codex", 'echo "$PROMPT|$RESUME" > "$RESULT"; echo "$RESUME"');
    const result = await run([shellAdapter("claude", "exit 2"), codex], 10_000, undefined, {
      provider: "codex",
      sessionId: "s-1",
      promptPath: "/p/continued.md",
    });
    expect(result).toMatchObject({ provider: "codex", sessionId: "s-1", resumed: true });
    expect(await readFile(join(dir, "result.md"), "utf8")).toBe("/p/continued.md|s-1\n");
  });

  it("starts a new session with the full prompt when the resumed session fails or its provider cannot run here", async () => {
    const codex = shellAdapter(
      "codex",
      'if [ -n "$RESUME" ]; then echo partial > "$RESULT"; exit 2; fi; test ! -e "$RESULT" && echo "$PROMPT" > "$RESULT"; echo new-1',
    );
    const failed = await run([codex], 10_000, undefined, { provider: "codex", sessionId: "s-1", promptPath: "/p/continued.md" });
    expect(failed).toMatchObject({ provider: "codex", sessionId: "new-1", resumed: false });
    expect(await readFile(join(dir, "result.md"), "utf8")).toBe(`${join(dir, "prompt.md")}\n`);
    const elsewhere = await run([codex], 10_000, undefined, { provider: "claude", sessionId: "s-1", promptPath: "/p/continued.md" });
    expect(elsewhere).toMatchObject({ provider: "codex", resumed: false });
  });

  it("fails PROVIDER when every provider fails", async () => {
    const error = await run([shellAdapter("claude", "exit 2"), shellAdapter("codex", "exit 3")]).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(AttemptFailure);
    expect(error instanceof AttemptFailure && error.failureCause).toBe("PROVIDER");
    expect(String(error)).toContain("claude: exit 2");
  });

  it("releases the run when no provider can run, but fails PROVIDER once one of them ran", async () => {
    const none = await run([shellAdapter("claude", "exit 69"), shellAdapter("codex", "exit 69")]).then(
      () => null,
      (e: unknown) => e,
    );
    expect(none).toBeInstanceOf(ReleaseRequired);
    expect(none instanceof ReleaseRequired && none.reason).toContain("no configured provider can run on this worker: claude (unavailable): exit 69");
    const some = await run([shellAdapter("claude", "exit 69"), shellAdapter("codex", "exit 3")]).then(
      () => null,
      (e: unknown) => e,
    );
    expect(some instanceof AttemptFailure && some.failureCause).toBe("PROVIDER");
    await expect(run([])).rejects.toBeInstanceOf(ReleaseRequired);
  });

  it("E-2: releases the run, not fails it, when cursor-agent cannot resolve its API host after a sleep (F9, D3)", async () => {
    const fake = join(dir, "cursor-agent");
    await writeFile(fake, '#!/bin/sh\necho "Error: [unavailable] getaddrinfo ENOTFOUND api2.cursor.sh" >&2\nexit 1\n');
    await chmod(fake, 0o755);
    const error = await run([createCursorAdapter({ PATH: process.env.PATH ?? "/bin" }, fake)]).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ReleaseRequired);
    expect(error instanceof ReleaseRequired && error.reason).toContain("cursor (unavailable)");
  });

  it("still fails PROVIDER when cursor-agent reports a workspace DNS error", async () => {
    const fake = join(dir, "cursor-agent");
    await writeFile(fake, '#!/bin/sh\necho "go test: getaddrinfo ENOTFOUND postgres" >&2\nexit 1\n');
    await chmod(fake, 0o755);
    const error = await run([createCursorAdapter({ PATH: process.env.PATH ?? "/bin" }, fake)]).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error instanceof AttemptFailure && error.failureCause).toBe("PROVIDER");
  });

  it("fails TIMEOUT when the step timeout elapses, without trying another provider", async () => {
    const error = await run([shellAdapter("claude", "sleep 30"), shellAdapter("codex", "exit 0")], 300).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error instanceof AttemptFailure && error.failureCause).toBe("TIMEOUT");
  });

  it("surfaces the abort reason (cancel, lease lost, shutdown)", async () => {
    const controller = new AbortController();
    const reason = new Error("cancelled for test");
    setTimeout(() => controller.abort(reason), 200);
    await expect(run([shellAdapter("claude", "sleep 30")], 10_000, controller.signal)).rejects.toBe(reason);
  });
});
