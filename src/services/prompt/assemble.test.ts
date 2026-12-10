import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { assemblePrompt, fill, KNOWN_PLACEHOLDERS, PROMPTS_DIR, type PromptContext } from "./assemble.ts";

const GOLDEN = join(import.meta.dirname, "../../../test/golden");
const HEAD = "1".repeat(40);
const BASE = "2".repeat(40);
const START = "3".repeat(40);
const CONFLICTED = "4".repeat(40);

const workspace = {
  repository: "git@example.com:acme/app.git",
  base_branch: "main",
  base_commit: BASE,
  integration_branch: "feature/login",
  integration_head: HEAD,
};

function context(extra: Partial<PromptContext>): PromptContext {
  return {
    stepType: "task",
    stepId: "implement.api",
    stageId: "implement",
    attemptDir: "/home/u/.ginkgo/data/attempts/A",
    resultPath: "/home/u/.ginkgo/data/attempts/A/result.md",
    inputsDir: "/home/u/.ginkgo/data/attempts/A/inputs",
    scratchDir: "/home/u/.ginkgo/data/attempts/A/scratch",
    workdir: "/home/u/.ginkgo/data/worktrees/A",
    workspaces: ["/home/u/workspace"],
    git: { mode: "none" },
    workspace: null,
    replansLeft: 2,
    maxPlanSteps: 50,
    isLastStage: false,
    resolve: null,
    instruction: "Do the thing.",
    actions: [],
    ...extra,
  };
}

async function allPrompts(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await allPrompts(path)));
    else out.push(path);
  }
  return out;
}

describe("prompt assembly", () => {
  it("plan without a workspace", async () => {
    const text = await assemblePrompt(context({ stepType: "plan", stepId: "intake.plan", stageId: "intake", instruction: "Plan the intake.\n" }));
    await expect(text).toMatchFileSnapshot(join(GOLDEN, "plan.md"));
  });

  it("code-writing plan node with numbered actions", async () => {
    const text = await assemblePrompt(
      context({
        git: { mode: "write", stepBranch: "ginkgo/run-1/implement.api", startCommit: START, resumedFrom: null },
        workspace,
        instruction: "Add the login endpoint.",
        actions: [
          { id: "commit-convention", content: "Use conventional commits." },
          { id: "review-diff", content: "Review your diff." },
        ],
      }),
    );
    await expect(text).toMatchFileSnapshot(join(GOLDEN, "task-write.md"));
  });

  it("code-writing step resumed from work an earlier attempt kept", async () => {
    const text = await assemblePrompt(
      context({
        git: { mode: "write", stepBranch: "ginkgo/run-1/implement.api", startCommit: START, resumedFrom: HEAD },
        workspace,
        instruction: "Add the login endpoint.",
      }),
    );
    expect(text).toContain(
      `starting at commit \`${START}\`. An earlier attempt of this step committed work on this branch before it asked the user, so the branch is at \`${HEAD}\`.`,
    );
  });

  it("synthesis of the last stage with a workspace", async () => {
    const text = await assemblePrompt(
      context({
        stepType: "synthesis",
        stepId: "deliver.synthesis",
        stageId: "deliver",
        git: { mode: "read", integrationHead: HEAD },
        workspace,
        isLastStage: true,
        instruction: "Summarize the delivery.",
      }),
    );
    await expect(text).toMatchFileSnapshot(join(GOLDEN, "synthesis-last.md"));
  });

  it("synthesis that may create the workspace", async () => {
    const text = await assemblePrompt(context({ stepType: "synthesis", stepId: "intake.synthesis", stageId: "intake", instruction: "Close intake." }));
    expect(text).toContain("add `workspace` to a `DONE` decision");
    expect(text).toContain("Later stages read your `result.md` as `stages/intake.md`.");
  });

  it("resolve step", async () => {
    const text = await assemblePrompt(
      context({
        stepType: "resolve",
        stepId: "implement.api.resolve-1",
        git: { mode: "write", stepBranch: "ginkgo/run-1/implement.api.resolve-1", startCommit: HEAD, resumedFrom: null },
        workspace,
        resolve: { stepId: "implement.api", branch: "ginkgo/run-1/implement.api", head: CONFLICTED },
        instruction: null,
      }),
    );
    await expect(text).toMatchFileSnapshot(join(GOLDEN, "resolve.md"));
  });

  it("never fills placeholders in workflow text", async () => {
    const text = await assemblePrompt(context({ instruction: "Keep {{step_id}} literally.", actions: [{ id: "a", content: "And {{nope}}." }] }));
    expect(text).toContain("Keep {{step_id}} literally.");
    expect(text).toContain("And {{nope}}.");
  });

  it("uses only known placeholders in prompts/", async () => {
    for (const path of await allPrompts(PROMPTS_DIR)) {
      const names = [...(await readFile(path, "utf8")).matchAll(/\{\{([^}]*)\}\}/g)].map((m) => m[1]);
      for (const name of names) expect(KNOWN_PLACEHOLDERS, `${relative(PROMPTS_DIR, path)} uses {{${name}}}`).toContain(name);
    }
  });

  it("refuses unknown or missing placeholder values", () => {
    expect(() => fill("{{bogus}}", {}, "x.md")).toThrow("unknown placeholder");
    expect(() => fill("{{step_id}}", {}, "x.md")).toThrow("has no value");
  });
});
