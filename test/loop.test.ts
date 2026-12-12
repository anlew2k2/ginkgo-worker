// End to end against an in-process fake server: `start` (startup checks, cleanup, pull loop) with the fixture
// provider, real Git on a local bare origin, plan → task → MERGE → synthesis with branch delivery.
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sleep } from "../src/lib/time.ts";
import { FakeEngine } from "./helpers/fakeEngine.ts";
import { FakeServer } from "./helpers/fakeServer.ts";
import { createOrigin, remoteHead, sh, type GitFixture } from "./helpers/git.ts";
import { tempHome, writeSettings, type TempHome } from "./helpers/home.ts";
import { fixtureTask as task, runUntilFinished as runLoop, sampleWorkflow, STAGES, startWorker } from "./helpers/loopHarness.ts";

const TOKEN = "gk_w_loop-test-token";

let fx: GitFixture;
let home: TempHome;
let server: FakeServer;
let engine: FakeEngine;

beforeEach(async () => {
  fx = await createOrigin();
  home = await tempHome();
  server = new FakeServer(() => engine, TOKEN);
  await server.start();
  await writeSettings(home, { url: server.url, token: TOKEN, providers: ["fixture"], concurrencies: 2 });
});

afterEach(async () => {
  await server.stop();
  await home.cleanup();
  await fx.cleanup();
});

async function runUntilFinished(): Promise<void> {
  await runLoop(home, () => engine);
}

const intake = (origin: string) => `  intake.synthesis:
    - outcome: DONE
      stage_result: PASS
      workspaces: [{repository: "${origin}", base_branch: main, integration_branch: feature/demo}]`;

describe("pull loop against a fake server", () => {
  it("runs plan → task → MERGE → synthesis, retrying an invalid result, and delivers the branch", async () => {
    engine = new FakeEngine(
      STAGES,
      task(`steps:
  intake.plan:
    - json: "{not json"
    - outcome: DONE
${intake(fx.origin)}
  build.plan:
    - nodes:
        - {id: code, content: "Write the demo file.", writes_code: true, repository: "${fx.origin}"}
  build.code:
    - commit: {message: "feat: demo", files: {"demo.txt": "demo\\n"}}`),
      await sampleWorkflow(),
    );
    await runUntilFinished();

    expect(engine.status).toBe("DONE");
    const byStep = engine.completions.map((c) => `${c.step ?? "MERGE"}:${c.body.outcome}${c.body.failure ? `/${c.body.failure.cause}` : ""}`);
    expect(byStep).toEqual([
      "intake.plan:FAILED/INVALID_OUTPUT",
      "intake.plan:DONE",
      "intake.synthesis:DONE",
      "build.plan:DONE",
      "build.code:DONE",
      "MERGE:DONE",
      "build.synthesis:DONE",
    ]);
    expect(engine.completions[0]?.body.failure?.detail).toContain("not valid JSON");

    const head = engine.merge?.integrationHead ?? "";
    expect(remoteHead(fx, "feature/demo")).toBe(head);
    expect(engine.delivered).toEqual([{ repository: fx.origin, branch: "feature/demo", commit: head }]);
    sh(fx.seed, ["fetch", "--quiet", "origin"]);
    expect(sh(fx.seed, ["show", `${head}:demo.txt`])).toBe("demo");
    expect(remoteHead(fx, `ginkgo/${engine.runId}/build.code`)).toBeNull();

    const synthesis = engine.completions.at(-1)?.body;
    expect(synthesis?.stage_result).toBe("PASS");
    expect(synthesis?.usage).toMatchObject({ provider: "fixture" });
    expect(synthesis?.workflow_version).toBe("v1.0.0");
    expect(synthesis?.result_md).not.toContain("```json");
    const prompt = await readFile(join(home.dir, "data", "attempts", engine.completions.at(-1)?.attempt ?? "", "prompt.md"), "utf8");
    expect(prompt).toContain("### 1. review-diff");
    const attemptDirs = await readdir(join(home.dir, "data", "attempts"));
    expect(attemptDirs.length).toBeGreaterThan(0);
    for (const dir of attemptDirs) expect(existsSync(join(home.dir, "data", "attempts", dir, "scratch"))).toBe(false);
    expect(
      server.requests.filter((r) => r.path !== "/api/v1/meta").every((r) => r.authorization === `Bearer ${TOKEN}` && r.workerVersion === "0.1.0-test"),
    ).toBe(true);
    expect(await readFile(join(home.dir, "worker.pid"), "utf8").catch(() => "gone")).toBe("gone");
  });

  it("keeps work committed before a question, continues from it after the answer, and merges it on DONE", async () => {
    engine = new FakeEngine(
      STAGES,
      task(`steps:
${intake(fx.origin)}
  build.plan:
    - nodes:
        - {id: code, content: "Write the demo files.", writes_code: true, repository: "${fx.origin}"}
  build.code:
    - outcome: NEEDS_HUMAN
      commit: {message: "feat: half", files: {"half.txt": "half\\n"}}
    - commit: {message: "feat: rest", files: {"rest.txt": "rest\\n"}}`),
      await sampleWorkflow(),
    );
    engine.autoAnswer = true;
    await runUntilFinished();

    expect(engine.status).toBe("DONE");
    const code = engine.completions.filter((c) => c.step === "build.code").map((c) => c.body.outcome);
    expect(code).toEqual(["NEEDS_HUMAN", "DONE"]);
    expect(engine.completions.find((c) => c.step === "build.code")?.body.git).toBeUndefined();
    const head = engine.merge?.integrationHead ?? "";
    sh(fx.seed, ["fetch", "--quiet", "origin"]);
    expect(sh(fx.seed, ["show", `${head}:half.txt`])).toBe("half");
    expect(sh(fx.seed, ["show", `${head}:rest.txt`])).toBe("rest");
    const resumed = engine.completions.filter((c) => c.step === "build.code")[1]?.attempt ?? "";
    expect(await readFile(join(home.dir, "data", "attempts", resumed, "prompt.md"), "utf8")).toContain("An earlier attempt of this step committed work");
  });

  it("never merges the commits of a step that returns NO_OP, even work kept before a question", async () => {
    engine = new FakeEngine(
      STAGES,
      task(`steps:
${intake(fx.origin)}
  build.plan:
    - nodes:
        - {id: code, content: "Write the demo file.", writes_code: true, repository: "${fx.origin}"}
  build.code:
    - outcome: NEEDS_HUMAN
      commit: {message: "feat: half", files: {"half.txt": "half\\n"}}
    - outcome: NO_OP`),
      await sampleWorkflow(),
    );
    engine.autoAnswer = true;
    await runUntilFinished();

    expect(engine.status).toBe("DONE");
    const byStep = engine.completions.map((c) => `${c.step ?? "MERGE"}:${c.body.outcome}`);
    expect(byStep).not.toContain("MERGE:DONE");
    const noop = engine.completions.find((c) => c.step === "build.code" && c.body.outcome === "NO_OP")?.body;
    expect(noop?.git?.head_commit).toBe(engine.steps.find((s) => s.key === "build.code")?.start_commit);
    expect(remoteHead(fx, "feature/demo")).toBe(fx.base);
    expect(engine.delivered).toEqual([]);
  });

  it("turns a merge conflict into a RESOLVE step that merges, then delivers", async () => {
    engine = new FakeEngine(
      STAGES,
      task(`steps:
${intake(fx.origin)}
  build.plan:
    - nodes:
        - {id: a, content: "Change shared.txt one way.", writes_code: true, repository: "${fx.origin}"}
        - {id: b, content: "Change shared.txt another way.", writes_code: true, repository: "${fx.origin}"}
  build.a:
    - commit: {message: "a", files: {"shared.txt": "from a\\n"}}
  build.b:
    - commit: {message: "b", files: {"shared.txt": "from b\\n"}}`),
      await sampleWorkflow(),
    );
    await runUntilFinished();

    expect(engine.status).toBe("DONE");
    // Whichever of a and b merges second conflicts; its RESOLVE step merges it taking "theirs" (the conflicted side).
    const resolved = engine.merge?.resolves.map((r) => r.resolves.step_id) ?? [];
    expect(resolved.length).toBe(1);
    const conflicted = resolved[0] ?? "";
    const resolveStep = `${conflicted}.resolve-1`;
    expect(engine.completions.map((c) => c.step)).toContain(resolveStep);
    expect(engine.merge?.steps.get(conflicted)?.state).toBe("CONFLICT");
    expect(engine.merge?.steps.get(resolveStep)?.state).toBe("MERGED");
    const head = engine.merge?.integrationHead ?? "";
    expect(engine.delivered.map((d) => d.commit)).toEqual([head]);
    sh(fx.seed, ["fetch", "--quiet", "origin"]);
    expect(sh(fx.seed, ["show", `${head}:shared.txt`])).toBe(conflicted === "build.a" ? "from a" : "from b");
  });

  it("stops the provider and completes CANCELLED when the run is cancelled", async () => {
    engine = new FakeEngine(
      STAGES,
      task(`steps:
  intake.plan:
    - sleep_ms: 30000`),
      await sampleWorkflow(),
    );
    const worker = startWorker(home);
    while (engine.attempts.size === 0) await sleep(20);
    await sleep(300);
    engine.status = "CANCELLING";
    engine.cancelRequested = true;
    const deadline = Date.now() + 10_000;
    while (engine.completions.length === 0 && Date.now() < deadline) await sleep(20);
    expect(await worker.stop()).toBe(0);
    expect(engine.completions.map((c) => c.body.outcome)).toEqual(["CANCELLED"]);
  });
});
