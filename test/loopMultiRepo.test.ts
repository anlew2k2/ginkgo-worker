// End to end with two repositories (MR1-MR8, MR11) against the fake server: one synthesis declares both, plan
// nodes target one repository each, one MERGE job merges both, read-only steps see both, and the last synthesis
// delivers one branch per repository, or asks the user when one repository does not match.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sleep } from "../src/lib/time.ts";
import { FakeEngine } from "./helpers/fakeEngine.ts";
import { FakeServer } from "./helpers/fakeServer.ts";
import { createOrigin, pushCommit, remoteHead, sh, type GitFixture } from "./helpers/git.ts";
import { tempHome, writeSettings, type TempHome } from "./helpers/home.ts";
import { fixtureTask, runUntilFinished, sampleWorkflow, STAGES } from "./helpers/loopHarness.ts";

const TOKEN = "gk_w_multi-repo-token";

let api: GitFixture;
let web: GitFixture;
let home: TempHome;
let server: FakeServer;
let engine: FakeEngine;

beforeEach(async () => {
  api = await createOrigin();
  web = await createOrigin();
  home = await tempHome();
  server = new FakeServer(() => engine, TOKEN);
  await server.start();
  await writeSettings(home, { url: server.url, token: TOKEN, providers: ["fixture"], concurrencies: 2 });
});

afterEach(async () => {
  await server.stop();
  await home.cleanup();
  await api.cleanup();
  await web.cleanup();
});

function script(buildSynthesis = ""): string {
  return `steps:
  intake.synthesis:
    - outcome: DONE
      stage_result: PASS
      workspaces:
        - {repository: "${api.origin}", base_branch: main, integration_branch: feature/demo}
        - {repository: "${web.origin}", base_branch: main, integration_branch: feature/demo}
  build.plan:
    - nodes:
        - {id: api-export, content: "Add the export endpoint.", writes_code: true, repository: "${api.origin}"}
        - {id: web-button, content: "Add the export button.", writes_code: true, repository: "${web.origin}", depends_on: [api-export]}
        - {id: review, content: "Review both repositories.", depends_on: [api-export, web-button]}
  build.api-export:
    - commit: {message: "feat: export", files: {"export.txt": "api\\n"}}
  build.web-button:
    - commit: {message: "feat: button", files: {"button.txt": "web\\n"}}
${buildSynthesis}`;
}

function show(fx: GitFixture, commit: string, path: string): string {
  sh(fx.seed, ["fetch", "--quiet", "origin"]);
  return sh(fx.seed, ["show", `${commit}:${path}`]);
}

describe("a run over two repositories", () => {
  it("creates both integration branches, merges each step into its own repository and delivers both branches", async () => {
    engine = new FakeEngine(STAGES, fixtureTask(script()), await sampleWorkflow());
    await runUntilFinished(home, () => engine);

    expect(engine.status).toBe("DONE");
    expect(engine.reason).toBe("BRANCH_DELIVERED");
    expect(engine.rejected).toEqual([]);
    expect(engine.intentCalls).toHaveLength(1);
    expect(engine.intentCalls[0]?.map((w) => w.repository)).toEqual([api.origin, web.origin]);
    expect(engine.workspaces.map((w) => [w.repository, w.base_commit])).toEqual([
      [api.origin, api.base],
      [web.origin, web.base],
    ]);

    const merge = engine.merge;
    if (!merge) throw new Error("no merge state");
    const apiHead = merge.repo(api.origin).integrationHead;
    const webHead = merge.repo(web.origin).integrationHead;
    expect(engine.delivered).toEqual([
      { repository: api.origin, branch: "feature/demo", commit: apiHead },
      { repository: web.origin, branch: "feature/demo", commit: webHead },
    ]);
    expect(remoteHead(api, "feature/demo")).toBe(apiHead);
    expect(remoteHead(web, "feature/demo")).toBe(webHead);
    expect(show(api, apiHead, "export.txt")).toBe("api");
    expect(show(web, webHead, "button.txt")).toBe("web");
    expect(() => show(web, webHead, "export.txt")).toThrow("Command failed");

    // web-button starts from web's head; its start commit belongs to web, not api.
    const webStep = engine.steps.find((s) => s.key === "build.web-button");
    expect(webStep?.repository).toBe(web.origin);
    expect(webStep?.start_commit).toBe(web.base);
    expect(engine.steps.find((s) => s.key === "build.review")?.repository).toBeNull();

    // The read-only review step worked in a folder with one worktree per repository.
    const review = engine.completions.find((c) => c.step === "build.review")?.attempt ?? "";
    const prompt = await readFile(join(home.dir, "data", "attempts", review, "prompt.md"), "utf8");
    expect(prompt).toContain(`- \`${api.origin}\`: base branch \`main\``);
    expect(prompt).toContain(`read-only worktree at \`${join(home.dir, "data", "worktrees", review, "origin")}\``);
    expect(prompt).toContain(`read-only worktree at \`${join(home.dir, "data", "worktrees", review, "origin-2")}\``);
    expect(await readdir(join(home.dir, "data", "worktrees"))).toEqual([]);
  });

  it("asks the user when one repository's branch does not match at delivery, and delivers after it is restored", async () => {
    const waitingSynthesis = `  build.synthesis:
    - {outcome: DONE, stage_result: PASS, sleep_ms: 1500}`;
    engine = new FakeEngine(STAGES, fixtureTask(script(waitingSynthesis)), await sampleWorkflow());
    engine.autoAnswer = true;
    let tampered = false;
    let restored = false;
    await runUntilFinished(
      home,
      () => engine,
      async () => {
        const synthesisRunning = [...engine.attempts.values()].some((a) => a.step === "build.synthesis");
        const webHead = engine.merge?.repo(web.origin).integrationHead ?? "";
        if (!tampered && synthesisRunning) {
          sh(web.seed, ["fetch", "--quiet", "origin"]);
          await pushCommit(web, webHead, "feature/demo", { "rogue.txt": "rogue\n" });
          tampered = true;
        }
        const asked = engine.completions.some((c) => c.step === "build.synthesis" && c.body.outcome === "NEEDS_HUMAN");
        if (tampered && asked && !restored) {
          sh(web.seed, ["push", "--quiet", "--force", "origin", `${webHead}:refs/heads/feature/demo`]);
          restored = true;
        }
        await sleep(0);
      },
    );

    expect(engine.status).toBe("DONE");
    const synthesis = engine.completions.filter((c) => c.step === "build.synthesis");
    expect(synthesis.map((c) => c.body.outcome)).toEqual(["NEEDS_HUMAN", "DONE"]);
    const question = synthesis[0]?.body;
    expect(question?.git).toBeUndefined();
    expect(question?.result_md).toContain(`\`${web.origin}\``);
    expect(question?.result_md).not.toContain(`\`${api.origin}\`:`);
    expect(engine.delivered.map((d) => d.repository)).toEqual([api.origin, web.origin]);
  });
});
