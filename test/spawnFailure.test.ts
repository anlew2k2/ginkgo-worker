// R-1 (W-1): Node throws some spawn errors synchronously (EPERM) instead of emitting them. Such a provider could not
// start, so it is `unavailable` like an asynchronous spawn error: the next provider runs, and when none can run the
// attempt is released, never failed with HARNESS.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolvePaths } from "../src/config/paths.ts";
import { Cooldowns } from "../src/domain/cooldown.ts";
import { AttemptFailure, ReleaseRequired } from "../src/domain/failure.ts";
import { silentLogger } from "../src/lib/log.ts";
import { createClaudeAdapter } from "../src/services/providers/claude.ts";
import { createCursorAdapter } from "../src/services/providers/cursor.ts";
import { runSupervised } from "../src/services/supervisor/supervisor.ts";
import { DEFAULT_TIMINGS } from "../src/usecases/context.ts";
import { runProviders } from "../src/usecases/providerRun.ts";

const spawnState = vi.hoisted(() => ({ throwFor: new Set<string>(), code: "EPERM" }));

vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: (...args: Parameters<typeof actual.spawn>) => {
      // The supervisor runs `/bin/sh -c <gate> <executable> ...`: the executable is the fourth argument.
      const argv: unknown = args[1];
      const executable = Array.isArray(argv) ? String(argv[2]) : "";
      if (spawnState.throwFor.has(executable))
        throw Object.assign(new Error(`spawn ${spawnState.code}`), { code: spawnState.code, errno: -1, syscall: "spawn" });
      return actual.spawn(...args);
    },
  };
});

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ginkgo-spawn-"));
  spawnState.throwFor.clear();
  spawnState.code = "EPERM";
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const env = { PATH: process.env.PATH ?? "/bin" };

describe("synchronous spawn failure", () => {
  it("AC1: a spawn that throws EPERM becomes a capture with a spawn error, classified unavailable", async () => {
    spawnState.throwFor.add("/no/such/claude");
    const capture = await runSupervised(
      { key: "a", label: "claude", executable: "/no/such/claude", args: [], cwd: dir, env, timeoutMs: 5_000 },
      { journalDir: join(dir, "journal"), graceMs: 100, stdoutCap: 1024, stderrCap: 1024 },
    );
    expect(capture.spawnError).toContain("EPERM");
    expect(capture.exitCode).toBeNull();
    const outcome = createClaudeAdapter(env, "/no/such/claude").parse(capture);
    expect(outcome.kind).toBe("unavailable");
  });

  it("AC2: when every provider fails to spawn, the attempt is released, not failed", async () => {
    spawnState.throwFor.add("/no/such/claude");
    spawnState.throwFor.add("/no/such/cursor-agent");
    const error = await runProviders(
      { paths: resolvePaths({ GINKGO_HOME: dir }), timings: { ...DEFAULT_TIMINGS, stopGraceMs: 100 }, log: silentLogger },
      {
        attemptId: "0193f000-0000-7000-8000-0000000000aa",
        providers: [createClaudeAdapter(env, "/no/such/claude"), createCursorAdapter(env, "/no/such/cursor-agent")],
        launch: { promptPath: join(dir, "prompt.md"), attemptDir: dir, workdir: dir, scratchDir: dir, readableDirs: [] },
        resultPath: join(dir, "result.md"),
        deadline: Date.now() + 10_000,
        signal: new AbortController().signal,
      },
    ).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ReleaseRequired);
    expect(error instanceof ReleaseRequired && error.reason).toContain("claude (unavailable): spawn failed: spawn EPERM");
    expect(error instanceof ReleaseRequired && error.reason).toContain("cursor (unavailable)");
  });

  it("keeps a synchronous throw that is not a refusal of this machine (invalid argument, E2BIG) a worker error, without a cooldown", async () => {
    for (const code of ["ERR_INVALID_ARG_VALUE", "E2BIG"]) {
      spawnState.code = code;
      spawnState.throwFor.add("/no/such/claude");
      const cooldowns = new Cooldowns();
      const error = await runProviders(
        { paths: resolvePaths({ GINKGO_HOME: dir }), timings: { ...DEFAULT_TIMINGS, stopGraceMs: 100 }, log: silentLogger, cooldowns },
        {
          attemptId: "0193f000-0000-7000-8000-0000000000aa",
          providers: [createClaudeAdapter(env, "/no/such/claude")],
          launch: { promptPath: join(dir, "prompt.md"), attemptDir: dir, workdir: dir, scratchDir: dir, readableDirs: [] },
          resultPath: join(dir, "result.md"),
          deadline: Date.now() + 10_000,
          signal: new AbortController().signal,
        },
      ).then(
        () => null,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(ReleaseRequired);
      expect(error).not.toBeInstanceOf(AttemptFailure);
      expect(String(error)).toContain(code);
      expect(cooldowns.until("claude")).toBeNull();
    }
  });
});
