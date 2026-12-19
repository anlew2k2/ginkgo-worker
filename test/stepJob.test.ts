// One STEP job against the fake server with scripted shell providers (R-3): the run's session is recorded only after
// the result passed validation, and a session that takes over from one that failed in the run folder is told so.
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolvePaths } from "../src/config/paths.ts";
import type { Settings } from "../src/config/settings.ts";
import { AttemptFailure } from "../src/domain/failure.ts";
import { silentLogger } from "../src/lib/log.ts";
import { WorkerApi } from "../src/services/ginkgo-client/api.ts";
import type { Claim } from "../src/services/ginkgo-client/decode.ts";
import type { ProviderAdapter } from "../src/services/providers/types.ts";
import { readRunSession, writeRunSession } from "../src/services/runSession.ts";
import type { Capture } from "../src/services/supervisor/supervisor.ts";
import type { WorkerContext } from "../src/usecases/context.ts";
import { runStepJob } from "../src/usecases/stepJob.ts";
import { FakeEngine } from "./helpers/fakeEngine.ts";
import { FakeServer } from "./helpers/fakeServer.ts";
import { fixtureTask, sampleWorkflow, STAGES, TIMINGS } from "./helpers/loopHarness.ts";

const TOKEN = "gk_w_stepjob-test-token";
const VALID = '# Done\\n\\n```json\\n{"outcome": "DONE"}\\n```\\n';

let dir: string;
let server: FakeServer;
let engine: FakeEngine;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ginkgo-stepjob-"));
  engine = new FakeEngine(STAGES, fixtureTask("steps: {}"), await sampleWorkflow());
  server = new FakeServer(() => engine, TOKEN);
  await server.start();
});

afterEach(async () => {
  await server.stop();
  await rm(dir, { recursive: true, force: true });
});

/** A provider played by a shell script; it prints the session id it ran in, and exit 69 plays `unavailable`. */
function shell(name: string, script: string): ProviderAdapter {
  return {
    name,
    probe: async () => "1.0.0",
    launch: (input) => ({
      executable: "/bin/sh",
      args: ["-c", script],
      cwd: input.workdir,
      env: { PATH: process.env.PATH ?? "/bin", RESULT: join(input.attemptDir, "result.md"), PROMPT: input.promptPath, RESUME: input.resumeSessionId ?? "" },
    }),
    parse: (c: Capture) =>
      c.exitCode === 0
        ? { kind: "ok", usage: null, sessionId: c.stdout.trim() || null }
        : { kind: c.exitCode === 69 ? "unavailable" : "error", detail: `exit ${String(c.exitCode)}: ${c.stderr.trim()}`, usage: null },
  };
}

function context(providers: ProviderAdapter[]): WorkerContext {
  const settings = { server: { url: server.url }, worker: { token: TOKEN, name: "t", workspaces: [], max_agents: 1, providers: [], mode: "personal" } };
  return {
    api: new WorkerApi({ baseUrl: server.url, token: TOKEN, workerVersion: "0.1.0-test" }),
    paths: resolvePaths({ GINKGO_HOME: dir }),
    live: () => ({ settings: settings as Settings, providers }),
    workflowsUrl: `${server.url}/workflows`,
    checkHealth: async () => undefined,
    timings: TIMINGS,
    log: silentLogger,
  };
}

function claimOf(): Claim {
  const claim = engine.claim();
  if (!claim) throw new Error("no claim");
  return claim;
}

async function job(ctx: WorkerContext, claim: Claim): Promise<unknown> {
  return runStepJob(ctx, claim, { attemptId: claim.attempt_id, signal: new AbortController().signal }).catch((error: unknown) => error);
}

describe("STEP job: honest context for a retry or a fallback (R-3)", () => {
  it("AC1: does not record a session whose result is invalid, and forgets a resumed one, so a retry never resumes it", async () => {
    const ctx = context([shell("sh", `printf 'no decision block' > "$RESULT"; if [ -n "$RESUME" ]; then echo "$RESUME"; else echo s-new; fi`)]);
    const fresh = await job(ctx, claimOf());
    expect(fresh instanceof AttemptFailure && fresh.failureCause).toBe("INVALID_OUTPUT");
    expect(await readRunSession(ctx.paths.sessions, engine.runId)).toBeNull();

    // The run's earlier session is resumed and produces an invalid result: it stops being the run's session.
    engine.releaseByUser();
    const claim = claimOf();
    await mkdir(join(ctx.paths.runs, engine.runId), { recursive: true });
    await writeRunSession(ctx.paths.sessions, engine.runId, { provider: "sh", session_id: "s-old", workflow_hash: claim.run.workflow_hash, actions: [] });
    const resumed = await job(ctx, claim);
    expect(resumed instanceof AttemptFailure && resumed.failureCause).toBe("INVALID_OUTPUT");
    expect(await readRunSession(ctx.paths.sessions, engine.runId)).toBeNull();
  });

  it("AC1: records the session once the result passed validation", async () => {
    const ctx = context([shell("sh", `printf '${VALID}' > "$RESULT"; echo s-good`)]);
    const result = await job(ctx, claimOf());
    expect(result).toMatchObject({ outcome: "DONE" });
    expect(await readRunSession(ctx.paths.sessions, engine.runId)).toMatchObject({ provider: "sh", session_id: "s-good" });
  });

  it("AC2: tells the session that takes over which provider failed, for how long, and to check the folder and actions.log", async () => {
    const failing = shell("claude", `echo half > half-done.txt; echo "boom: tests broke" >&2; exit 2`);
    const taking = shell("codex", `cp "$PROMPT" "$(dirname "$RESULT")/seen-prompt.md"; printf '${VALID}' > "$RESULT"; echo s-2`);
    const ctx = context([failing, taking]);
    const claim = claimOf();
    expect(await job(ctx, claim)).toMatchObject({ outcome: "DONE" });
    const attemptDir = join(ctx.paths.attempts, claim.attempt_id);
    const seen = await readFile(join(attemptDir, "seen-prompt.md"), "utf8");
    expect(seen).toBe(await readFile(join(attemptDir, "prompt-takeover.md"), "utf8"));
    expect(seen).toContain("## An earlier try of this step");
    expect(seen).toMatch(/- `claude` ran for \d+ s and failed: exit 2: boom: tests broke/);
    expect(seen).toContain("run `git status`");
    expect(seen).toContain("read `actions.log`");
    expect(await readFile(join(attemptDir, "prompt.md"), "utf8")).not.toContain("An earlier try");
  });

  it("AC2: gives no note after a provider that never ran in the folder (spawn failure or quota before any work)", async () => {
    const unavailable = shell("claude", "exit 69");
    const taking = shell("codex", `cp "$PROMPT" "$(dirname "$RESULT")/seen-prompt.md"; printf '${VALID}' > "$RESULT"; echo s-2`);
    const ctx = context([unavailable, taking]);
    const claim = claimOf();
    expect(await job(ctx, claim)).toMatchObject({ outcome: "DONE" });
    const seen = await readFile(join(ctx.paths.attempts, claim.attempt_id, "seen-prompt.md"), "utf8");
    expect(seen).not.toContain("An earlier try");
  });
});
