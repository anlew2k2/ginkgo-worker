// End to end against an in-process fake server (API 3.0): `start` (startup checks, cleanup, pull loop) with the
// fixture provider working in the run folder, plan → nodes → synthesis across two stages, questions, a run that
// moved from another worker, release when no provider can run (NG4), the user's release and cancel.
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createLogger } from "../src/lib/log.ts";
import { sleep } from "../src/lib/time.ts";
import { FakeEngine } from "./helpers/fakeEngine.ts";
import { FakeServer } from "./helpers/fakeServer.ts";
import { tempHome, writeSettings, type TempHome } from "./helpers/home.ts";
import { fixtureTask as task, runUntilFinished as runLoop, sampleWorkflow, STAGES, startWorker } from "./helpers/loopHarness.ts";

const TOKEN = "gk_w_loop-test-token";

let home: TempHome;
let server: FakeServer;
let engine: FakeEngine;

beforeEach(async () => {
  home = await tempHome();
  server = new FakeServer(() => engine, TOKEN);
  await server.start();
  await writeSettings(home, { url: server.url, token: TOKEN, providers: ["fixture"], workspaces: [home.dir] });
});

afterEach(async () => {
  await server.stop();
  await home.cleanup();
});

async function runUntilFinished(): Promise<void> {
  await runLoop(home, () => engine);
}

function runFolder(): string {
  return join(home.dir, "data", "runs", engine.runId);
}

async function promptOf(attempt: string | undefined): Promise<string> {
  return readFile(join(home.dir, "data", "attempts", attempt ?? "", "prompt.md"), "utf8");
}

async function until(condition: () => boolean, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition() && Date.now() < deadline) await sleep(20);
  expect(condition()).toBe(true);
}

const BUILD = `  build.plan:
    - nodes:
        - {id: write, content: "Write the notes."}
        - {id: check, content: "Check the notes.", depends_on: [write]}
  build.write:
    - files: {"notes/a.md": "hello\\n"}
  build.check:
    - requires: [notes/a.md]`;

describe("pull loop against a fake server", () => {
  it("runs both stages in one run folder, retrying an invalid result, with no Git or workspace fields", async () => {
    engine = new FakeEngine(
      STAGES,
      task(`steps:
  intake.plan:
    - json: "{not json"
    - outcome: DONE
${BUILD}
  build.synthesis:
    - requires: [notes/a.md]`),
      await sampleWorkflow(),
    );
    await runUntilFinished();

    expect(engine.status).toBe("DONE");
    const byStep = engine.completions.map((c) => `${c.step}:${c.body.outcome}${c.body.failure ? `/${c.body.failure.cause}` : ""}`);
    expect(byStep).toEqual([
      "intake.plan:FAILED/INVALID_OUTPUT",
      "intake.plan:DONE",
      "intake.synthesis:DONE",
      "build.plan:DONE",
      "build.write:DONE",
      "build.check:DONE",
      "build.synthesis:DONE",
    ]);
    expect(engine.completions[0]?.body.failure?.detail).toContain("not valid JSON");
    expect(engine.rejected).toEqual([]);
    expect(engine.completions.find((c) => c.step === "build.plan")?.body.nodes).toEqual([
      { id: "write", content: "Write the notes.", depends_on: [], actions: [] },
      { id: "check", content: "Check the notes.", depends_on: ["write"], actions: [] },
    ]);
    expect(await readFile(join(runFolder(), "notes", "a.md"), "utf8")).toBe("hello\n");

    const synthesis = engine.completions.at(-1)?.body;
    expect(synthesis?.stage_result).toBe("PASS");
    expect(synthesis?.usage).toMatchObject({ provider: "fixture" });
    expect(synthesis?.workflow_version).toBe("v1.0.0");
    expect(synthesis?.result_md).not.toContain("```json");
    const last = await promptOf(engine.completions.at(-1)?.attempt);
    expect(last).toContain("### 1. review-diff");
    expect(last).toContain(`Your working directory is the run folder \`${runFolder()}\`.`);
    expect(last).toContain(`You may read the configured workspaces (\`${home.dir}\`)`);
    for (const completion of engine.completions) expect(await promptOf(completion.attempt)).not.toContain("moved here from another worker");

    const attemptDirs = await readdir(join(home.dir, "data", "attempts"));
    expect(attemptDirs.length).toBe(engine.completions.length);
    for (const dir of attemptDirs) expect(existsSync(join(home.dir, "data", "attempts", dir, "scratch"))).toBe(false);
    expect(
      server.requests.filter((r) => r.path !== "/api/v1/meta").every((r) => r.authorization === `Bearer ${TOKEN}` && r.workerVersion === "0.1.0-test"),
    ).toBe(true);
    expect(await readFile(join(home.dir, "worker.pid"), "utf8").catch(() => "gone")).toBe("gone");
  });

  it("keeps the run folder across a question, so the attempt after the answer continues from it", async () => {
    engine = new FakeEngine(
      STAGES,
      task(`steps:
  build.plan:
    - nodes: [{id: write, content: "Write the notes."}]
  build.write:
    - outcome: NEEDS_HUMAN
      files: {"half.md": "half\\n"}
    - requires: [half.md]
      files: {"rest.md": "rest\\n"}`),
      await sampleWorkflow(),
    );
    engine.autoAnswer = true;
    await runUntilFinished();

    expect(engine.status).toBe("DONE");
    expect(engine.completions.filter((c) => c.step === "build.write").map((c) => c.body.outcome)).toEqual(["NEEDS_HUMAN", "DONE"]);
    // Besides the agent's files, the folder holds only its own record of the run's work (R-5).
    expect(await readdir(runFolder())).toEqual([".ginkgo", "half.md", "rest.md"]);
    expect(existsSync(join(runFolder(), ".ginkgo", "state.json"))).toBe(true);
  });

  it("logs f1_leak_detected for a NEEDS_HUMAN question with internal scaffolding, without rejecting it (D2)", async () => {
    engine = new FakeEngine(
      STAGES,
      task(`steps:
  build.plan:
    - nodes: [{id: write, content: "Write the notes."}]
  build.write:
    - outcome: NEEDS_HUMAN
      result_md: "## What I did\\n\\nRead the code.\\n\\n## Evidence\\n\\n- report.md SHA-256 0000\\n\\n## Questions\\n\\n1. A or B?\\n"
    - files: {"notes.md": "done\\n"}`),
      await sampleWorkflow(),
    );
    engine.autoAnswer = true;
    const lines: string[] = [];
    const worker = startWorker(home, { log: createLogger("info", (line) => lines.push(line)) });
    await until(() => engine.status !== "RUNNING", 60_000);
    expect(await worker.stop()).toBe(0);

    expect(engine.status).toBe("DONE");
    expect(engine.completions.filter((c) => c.step === "build.write").map((c) => c.body.outcome)).toEqual(["NEEDS_HUMAN", "DONE"]);
    const leaks = lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.event === "f1_leak_detected");
    expect(leaks).toHaveLength(1);
    expect(leaks[0]).toMatchObject({ level: "warn", step_id: "build.write", signals: ["sha256", "what_i_did", "evidence_heading"] });
    expect(JSON.stringify(leaks[0])).not.toContain("Read the code");
  });

  it("tells the agent when the run moved here from another worker (new folder, earlier stage results)", async () => {
    engine = new FakeEngine(STAGES, task("steps: {}"), await sampleWorkflow(), { intake: "# Intake\n\nDone on another worker.\n" });
    await runUntilFinished();

    expect(engine.status).toBe("DONE");
    const [first, second] = engine.completions;
    expect(first?.step).toBe("build.plan");
    expect(await promptOf(first?.attempt)).toContain(
      "This run was moved here from another worker, so the folder started empty: earlier work done on another worker is not in this folder, and neither is its `actions.log`.",
    );
    expect(await promptOf(second?.attempt)).not.toContain("moved here from another worker");
  });

  it("ends the run early when a synthesis returns finish_run; later stages never run", async () => {
    engine = new FakeEngine(
      STAGES,
      task('steps:\n  intake.synthesis:\n    - {stage_result: NO_OP, finish_run: true, result_md: "# Not needed\\n\\nThe feature already exists."}'),
      await sampleWorkflow(),
    );
    await runUntilFinished();

    expect(engine.status).toBe("DONE");
    expect(engine.completions.map((c) => c.step)).toEqual(["intake.plan", "intake.synthesis"]);
    expect(engine.completions.at(-1)?.body).toMatchObject({ outcome: "DONE", stage_result: "NO_OP", finish_run: true });
    expect(engine.steps.some((s) => s.stage === "build")).toBe(false);
    expect(engine.rejected).toEqual([]);
  });

  it("rejects finish_run on a step that is not a synthesis as INVALID_OUTPUT", async () => {
    engine = new FakeEngine(STAGES, task("steps:\n  intake.plan:\n    - {finish_run: true}\n    - outcome: DONE"), await sampleWorkflow());
    await runUntilFinished();

    expect(engine.status).toBe("DONE");
    const first = engine.completions[0]?.body;
    expect(first?.failure).toMatchObject({ cause: "INVALID_OUTPUT", detail: expect.stringContaining("only a synthesis can end the run") });
    expect(engine.completions.some((c) => c.body.finish_run !== undefined)).toBe(false);
  });

  it("sends the agent's own FAILED as BLOCKED with its report, and the run fails without a retry (NG11)", async () => {
    engine = new FakeEngine(
      STAGES,
      task('steps:\n  intake.plan:\n    - {outcome: FAILED, result_md: "# Blocked\\n\\nThe API is gone."}'),
      await sampleWorkflow(),
    );
    await runUntilFinished();

    expect(engine.status).toBe("FAILED");
    expect(engine.completions).toHaveLength(1);
    const body = engine.completions[0]?.body;
    expect(body?.failure?.cause).toBe("BLOCKED");
    expect(body?.failure?.detail).toContain("The API is gone.");
    expect(body?.result_md).toContain("The API is gone.");
  });

  it("releases the run instead of failing the attempt when no provider can run (NG4)", async () => {
    engine = new FakeEngine(STAGES, task("steps:\n  intake.plan:\n    - fail: UNAVAILABLE"), await sampleWorkflow());
    const worker = startWorker(home);
    await until(() => engine.releases.length >= 1);
    // The unavailable provider now cools down (default 15 minutes, no reset time named): the health checks of the
    // test's short schedule cannot resume claims, so the run is not claimed and released again in a loop.
    await sleep(1_500);
    expect(engine.releases).toHaveLength(1);
    expect(await worker.stop()).toBe(0);

    expect(engine.completions).toEqual([]);
    expect(engine.releases[0]).toMatchObject({ step: "intake.plan" });
    expect(engine.releases[0]?.reason).toContain("no configured provider can run on this worker: fixture (unavailable)");
    // Released attempts are listed in attempts.md but never counted as failures.
    expect(engine.steps.find((s) => s.key === "intake.plan")?.attempts.every((a) => a.status === "CANCELLED")).toBe(true);
    expect(engine.status).toBe("RUNNING");
  });

  it("drains: claims nothing new and lets the running attempt finish instead of releasing it", async () => {
    engine = new FakeEngine(STAGES, task("steps:\n  intake.plan:\n    - outcome: DONE\n      sleep_ms: 800"), await sampleWorkflow());
    const worker = startWorker(home);
    await until(() => engine.attempts.size === 1);
    expect(await worker.drain()).toBe(0);
    expect(engine.releases).toEqual([]);
    expect(engine.completions).toHaveLength(1);
    expect(engine.completions[0]).toMatchObject({ step: "intake.plan", body: { outcome: "DONE" } });
    // The next step became READY but was not claimed: nothing runs and only the drained attempt completed.
    expect(engine.attempts.size).toBe(0);
  });

  it("abandons an attempt the user released, and releases the running attempt at shutdown instead of failing it", async () => {
    engine = new FakeEngine(STAGES, task("steps:\n  intake.plan:\n    - sleep_ms: 30000"), await sampleWorkflow());
    const worker = startWorker(home);
    await until(() => engine.attempts.size === 1);
    const [first] = [...engine.attempts.keys()];
    await sleep(300);
    engine.releaseByUser();
    await until(() => engine.attempts.size === 1 && !engine.attempts.has(first ?? ""));
    const [second] = [...engine.attempts.keys()];
    expect(await worker.stop()).toBe(0);

    // Neither attempt is completed: the first was dropped (lease lost), the second released by the shutdown.
    expect(engine.completions).toEqual([]);
    expect(engine.releases).toEqual([{ attempt: second, step: "intake.plan", reason: "the worker is shutting down" }]);
    expect(engine.steps.find((s) => s.key === "intake.plan")?.status).toBe("READY");
  });

  it("stops the older attempt of a run before it starts a newer claim of the same run (NG8 × NG4)", async () => {
    engine = new FakeEngine(STAGES, task("steps:\n  intake.plan:\n    - sleep_ms: 30000"), await sampleWorkflow());
    const lines: string[] = [];
    // A heartbeat far away: only the superseding claim can stop the first attempt.
    const worker = startWorker(home, { timings: { heartbeatMs: 60_000 }, log: createLogger("info", (line) => lines.push(line)) });
    await until(() => engine.attempts.size === 1);
    const [first] = [...engine.attempts.keys()];
    await until(() => lines.some((l) => l.includes('"provider.start"') && l.includes(first ?? "-")));
    engine.releaseByUser();
    await until(() => lines.some((l) => l.includes('"provider.start"') && !l.includes(first ?? "-")));
    const [second] = [...engine.attempts.keys()];
    expect(await worker.stop()).toBe(0);

    const at = (event: string, id: string | undefined) => lines.findIndex((l) => l.includes(`"${event}"`) && l.includes(id ?? "-"));
    expect(at("attempt.superseded", first)).toBeGreaterThanOrEqual(0);
    expect(lines[at("attempt.superseded", first)]).toContain(second);
    // The first agent had exited (its attempt abandoned) before the second agent started.
    expect(at("attempt.abandoned", first)).toBeGreaterThan(at("attempt.superseded", first));
    expect(at("provider.start", second)).toBeGreaterThan(at("attempt.abandoned", first));
    expect(lines[at("attempt.abandoned", first)]).toContain("superseded");
    expect(engine.completions).toEqual([]);
  });

  it("stops the provider and completes CANCELLED when the run is cancelled", async () => {
    engine = new FakeEngine(STAGES, task("steps:\n  intake.plan:\n    - sleep_ms: 30000"), await sampleWorkflow());
    const worker = startWorker(home);
    await until(() => engine.attempts.size === 1);
    await sleep(300);
    engine.status = "CANCELLING";
    engine.cancelRequested = true;
    await until(() => engine.completions.length === 1, 10_000);
    expect(await worker.stop()).toBe(0);
    expect(engine.completions.map((c) => c.body.outcome)).toEqual(["CANCELLED"]);
  });
});
