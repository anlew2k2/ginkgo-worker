// End to end against an in-process fake server: `start` (startup checks, cleanup, pull loop) with the fixture
// provider, real Git on a local bare origin, plan → task → MERGE → synthesis with branch delivery.
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startCommand } from "../src/cli/commands.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { decodeWorkflowIndex, workflowFileSet, workflowHash } from "../src/domain/workflow.ts";
import { silentLogger } from "../src/lib/log.ts";
import { sleep } from "../src/lib/time.ts";
import type { Timings } from "../src/usecases/context.ts";
import { parse } from "yaml";
import { FakeEngine, type StageDef } from "./helpers/fakeEngine.ts";
import { FakeServer, WORKFLOWS_DIR } from "./helpers/fakeServer.ts";
import { createOrigin, remoteHead, sh, type GitFixture } from "./helpers/git.ts";
import { tempHome, writeSettings, type TempHome } from "./helpers/home.ts";

const TOKEN = "gk_w_loop-test-token";
const STAGES: StageDef[] = [
  {
    id: "intake",
    steps: [
      { id: "plan", type: "plan" },
      { id: "synthesis", type: "synthesis" },
    ],
  },
  {
    id: "build",
    steps: [
      { id: "plan", type: "plan" },
      { id: "synthesis", type: "synthesis", actions: ["review-diff"] },
    ],
  },
];
const TIMINGS: Timings = {
  heartbeatMs: 100,
  leaseMs: 5_000,
  idleBackoffMs: [20, 50, 100],
  retryDelaysMs: [20, 50],
  stopGraceMs: 500,
  captureBytes: 256 * 1024,
};

let fx: GitFixture;
let home: TempHome;
let server: FakeServer;
let engine: FakeEngine;

async function sampleHash(): Promise<string> {
  const dir = join(WORKFLOWS_DIR, "sample", "v1.0.0");
  const index = decodeWorkflowIndex(parse(await readFile(join(dir, "index.yaml"), "utf8")));
  const files = new Map<string, Uint8Array>();
  for (const path of workflowFileSet(index)) files.set(path, await readFile(join(dir, path)));
  return workflowHash(files);
}

function task(script: string): string {
  return `Build the demo.\n\n\`\`\`ginkgo-fixture\n${script}\n\`\`\`\n`;
}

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
  const signals = new EventEmitter();
  const worker = startCommand({
    paths: resolvePaths({ GINKGO_HOME: home.dir }),
    log: silentLogger,
    out: () => undefined,
    env: { ...process.env, GINKGO_FIXTURE_AGENTS: "1" },
    workerVersion: "0.1.0-test",
    timings: TIMINGS,
    signals,
  });
  const deadline = Date.now() + 60_000;
  while (engine.status === "RUNNING" && Date.now() < deadline) await sleep(50);
  signals.emit("SIGTERM");
  expect(await worker).toBe(0);
}

const intake = (origin: string) => `  intake.synthesis:
    - outcome: DONE
      stage_result: PASS
      workspace: {repository: "${origin}", base_branch: main, integration_branch: feature/demo}`;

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
        - {id: code, content: "Write the demo file.", writes_code: true}
  build.code:
    - commit: {message: "feat: demo", files: {"demo.txt": "demo\\n"}}`),
      { slug: "sample", version: "v1.0.0", hash: await sampleHash() },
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
    expect(engine.delivered).toEqual({ repository: fx.origin, branch: "feature/demo", commit: head });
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
        - {id: code, content: "Write the demo files.", writes_code: true}
  build.code:
    - outcome: NEEDS_HUMAN
      commit: {message: "feat: half", files: {"half.txt": "half\\n"}}
    - commit: {message: "feat: rest", files: {"rest.txt": "rest\\n"}}`),
      { slug: "sample", version: "v1.0.0", hash: await sampleHash() },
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
        - {id: code, content: "Write the demo file.", writes_code: true}
  build.code:
    - outcome: NEEDS_HUMAN
      commit: {message: "feat: half", files: {"half.txt": "half\\n"}}
    - outcome: NO_OP`),
      { slug: "sample", version: "v1.0.0", hash: await sampleHash() },
    );
    engine.autoAnswer = true;
    await runUntilFinished();

    expect(engine.status).toBe("DONE");
    const byStep = engine.completions.map((c) => `${c.step ?? "MERGE"}:${c.body.outcome}`);
    expect(byStep).not.toContain("MERGE:DONE");
    const noop = engine.completions.find((c) => c.step === "build.code" && c.body.outcome === "NO_OP")?.body;
    expect(noop?.git?.head_commit).toBe(engine.steps.find((s) => s.key === "build.code")?.start_commit);
    expect(remoteHead(fx, "feature/demo")).toBe(fx.base);
    expect(engine.delivered).toBeNull();
  });

  it("turns a merge conflict into a RESOLVE step that merges, then delivers", async () => {
    engine = new FakeEngine(
      STAGES,
      task(`steps:
${intake(fx.origin)}
  build.plan:
    - nodes:
        - {id: a, content: "Change shared.txt one way.", writes_code: true}
        - {id: b, content: "Change shared.txt another way.", writes_code: true}
  build.a:
    - commit: {message: "a", files: {"shared.txt": "from a\\n"}}
  build.b:
    - commit: {message: "b", files: {"shared.txt": "from b\\n"}}`),
      { slug: "sample", version: "v1.0.0", hash: await sampleHash() },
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
    expect(engine.delivered?.commit).toBe(head);
    sh(fx.seed, ["fetch", "--quiet", "origin"]);
    expect(sh(fx.seed, ["show", `${head}:shared.txt`])).toBe(conflicted === "build.a" ? "from a" : "from b");
  });

  it("stops the provider and completes CANCELLED when the run is cancelled", async () => {
    engine = new FakeEngine(
      STAGES,
      task(`steps:
  intake.plan:
    - sleep_ms: 30000`),
      { slug: "sample", version: "v1.0.0", hash: await sampleHash() },
    );
    const signals = new EventEmitter();
    const worker = startCommand({
      paths: resolvePaths({ GINKGO_HOME: home.dir }),
      log: silentLogger,
      out: () => undefined,
      env: { ...process.env, GINKGO_FIXTURE_AGENTS: "1" },
      workerVersion: "0.1.0-test",
      timings: TIMINGS,
      signals,
    });
    while (engine.attempts.size === 0) await sleep(20);
    await sleep(300);
    engine.status = "CANCELLING";
    engine.cancelRequested = true;
    const deadline = Date.now() + 10_000;
    while (engine.completions.length === 0 && Date.now() < deadline) await sleep(20);
    signals.emit("SIGTERM");
    expect(await worker).toBe(0);
    expect(engine.completions.map((c) => c.body.outcome)).toEqual(["CANCELLED"]);
  });
});
