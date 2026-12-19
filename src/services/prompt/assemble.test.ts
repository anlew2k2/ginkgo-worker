import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { assemblePrompt, fill, formatDuration, KNOWN_PLACEHOLDERS, PROMPTS_DIR, type PromptContext } from "./assemble.ts";

const GOLDEN = join(import.meta.dirname, "../../../test/golden");
const RUN_FOLDER = "/home/u/.ginkgo/data/runs/0193f000-0000-7000-8000-000000000001";

function context(extra: Partial<PromptContext>): PromptContext {
  return {
    stepType: "task",
    stepId: "implement.api",
    stageId: "implement",
    attemptDir: "/home/u/.ginkgo/data/attempts/A",
    resultPath: "/home/u/.ginkgo/data/attempts/A/result.md",
    inputsDir: "/home/u/.ginkgo/data/attempts/A/inputs",
    scratchDir: "/home/u/.ginkgo/data/attempts/A/scratch",
    runFolder: RUN_FOLDER,
    movedFromAnotherWorker: false,
    workspaces: ["/home/u/workspace", "/home/u/notes"],
    replansLeft: 2,
    maxPlanSteps: 50,
    isLastStage: false,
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
  it("plan", async () => {
    const text = await assemblePrompt(context({ stepType: "plan", stepId: "intake.plan", stageId: "intake", instruction: "Plan the intake.\n" }));
    await expect(text).toMatchFileSnapshot(join(GOLDEN, "plan.md"));
  });

  it("plan node with numbered actions", async () => {
    const text = await assemblePrompt(
      context({
        instruction: "Add the login endpoint.",
        actions: [
          { id: "commit-convention", content: "Use conventional commits." },
          { id: "review-diff", content: "Review your diff." },
        ],
      }),
    );
    await expect(text).toMatchFileSnapshot(join(GOLDEN, "task.md"));
  });

  it("continues the run's session: adds the continuation note and names actions already given (API 3.2)", async () => {
    const text = await assemblePrompt(
      context({
        instruction: "Fix the review findings.",
        actions: [
          { id: "skill-go-convention", content: "LONG CONVENTION TEXT" },
          { id: "evidence", content: "What counts as evidence." },
        ],
        continued: { actionsGiven: new Set(["skill-go-convention"]) },
      }),
    );
    await expect(text).toMatchFileSnapshot(join(GOLDEN, "task-continued.md"));
    expect(text.indexOf("## This session goes on")).toBeLessThan(text.indexOf("## Working folder"));
    expect(text).not.toContain("LONG CONVENTION TEXT");
    expect(text).toContain("### 1. skill-go-convention\n\nGiven in full earlier in this session; it applies as given.");
    expect(text).toContain("### 2. evidence\n\nWhat counts as evidence.");
    expect(await assemblePrompt(context({}))).not.toContain("This session goes on");
  });

  it("tells a session that takes over which earlier sessions of the attempt failed, and to check the folder first (R-3)", async () => {
    const text = await assemblePrompt(
      context({
        instruction: "Add the login endpoint.",
        takeover: [
          { provider: "codex", resumed: true, durationMs: 4_000, detail: "exited with 1;\n stderr: boom" },
          { provider: "claude", resumed: false, durationMs: 192_000, detail: "x".repeat(400) },
        ],
      }),
    );
    await expect(text).toMatchFileSnapshot(join(GOLDEN, "task-takeover.md"));
    expect(text).toContain("- `codex` (resumed session) ran for 4 s and failed: exited with 1; stderr: boom");
    expect(text).toContain(`- \`claude\` ran for 3 min 12 s and failed: ${"x".repeat(300)}…`);
    expect(text.indexOf("## Working folder")).toBeLessThan(text.indexOf("## An earlier try of this step"));
    expect(text.indexOf("## An earlier try of this step")).toBeLessThan(text.indexOf("## Inputs"));
    expect(await assemblePrompt(context({ takeover: [] }))).not.toContain("An earlier try");
    expect([formatDuration(400), formatDuration(59_600), formatDuration(3_900_000)]).toEqual(["0 s", "1 min 0 s", "1 h 5 min"]);
  });

  it("lists scoped skills with their scope and file instead of inlining them", async () => {
    const text = await assemblePrompt(
      context({
        actions: [{ id: "evidence", content: "What counts as evidence." }],
        skills: [{ id: "skill-go-convention", scope: "new and changed Go code in this run.", path: "/a/skills/skill-go-convention.md" }],
      }),
    );
    expect(text).toContain("## Skills");
    expect(text).toContain("- `skill-go-convention` — new and changed Go code in this run. File: `/a/skills/skill-go-convention.md`");
    expect(text.indexOf("## Actions")).toBeLessThan(text.indexOf("## Skills"));
    expect(await assemblePrompt(context({}))).not.toContain("## Skills");
  });

  it("synthesis of the last stage", async () => {
    const text = await assemblePrompt(
      context({ stepType: "synthesis", stepId: "deliver.synthesis", stageId: "deliver", isLastStage: true, instruction: "Summarize the delivery." }),
    );
    await expect(text).toMatchFileSnapshot(join(GOLDEN, "synthesis-last.md"));
  });

  it("offers a synthesis to end the run early for the user (finish_run)", async () => {
    const text = await assemblePrompt(context({ stepType: "synthesis", stepId: "define.synthesis", stageId: "define", instruction: "Close define." }));
    expect(text).toContain('`{"outcome": "DONE", "stage_result": "NO_OP", "finish_run": true}`');
    expect(text).toContain("later stages will not run, so `result.md` is what the user receives");
    expect(text).toContain("the outcome first, then the reasoning, then the recommended next step");
    expect(await assemblePrompt(context({}))).not.toContain("finish_run");
  });

  it("synthesis of another stage", async () => {
    const text = await assemblePrompt(context({ stepType: "synthesis", stepId: "intake.synthesis", stageId: "intake", instruction: "Close intake." }));
    expect(text).toContain("Later stages read your `result.md` as `stages/intake.md`.");
    expect(text).not.toContain("This is the last stage");
  });

  it("names the run folder and the workspaces, and has no Git orchestration rules (NG2, NG5)", async () => {
    const text = await assemblePrompt(context({}));
    expect(text).toContain(`Your working directory is the run folder \`${RUN_FOLDER}\`.`);
    expect(text).toContain("You may read the configured workspaces (`/home/u/workspace`, `/home/u/notes`), but write only in the run folder");
    expect(text).toContain("clone it or add a Git worktree of it inside the run folder");
    expect(text).not.toMatch(/Never push|integration branch|step branch|writes_code/);
    expect(await assemblePrompt(context({ workspaces: [] }))).toContain("You may read the configured workspaces (none configured)");
  });

  it("never promises files in the run folder, and says when the run moved here from another worker (NG4, NG9)", async () => {
    const plain = await assemblePrompt(context({}));
    expect(plain).toContain("so do not assume any file is there: check what is actually present");
    expect(plain).not.toContain("moved here from another worker");
    const moved = await assemblePrompt(context({ movedFromAnotherWorker: true }));
    expect(moved).toContain(
      "later steps of the run on this worker find what you leave. This run was moved here from another worker, so the folder started empty: earlier work done on another worker is not in this folder, and neither is its `actions.log`.",
    );
  });

  it("says when the run folder is out of date because the run went on elsewhere (A→B→A, R-5)", async () => {
    const text = await assemblePrompt(context({ staleFolder: true }));
    expect(text).toContain(
      "later steps of the run on this worker find what you leave. This run went on on another worker after it last ran here, so this folder is out of date",
    );
    expect(text).not.toContain("so the folder started empty");
    // A new folder says it moved, not that it is out of date.
    expect(await assemblePrompt(context({ staleFolder: true, movedFromAnotherWorker: true }))).not.toContain("out of date");
  });

  it("lists files that earlier results name but the run folder does not hold as listed (R-5)", async () => {
    const problems = [
      { path: "docs/spec.md", problem: "changed" as const },
      { path: "out/gone.md", problem: "missing" as const },
      ...Array.from({ length: 30 }, (_, i) => ({ path: `many/${i}.md`, problem: "missing" as const })),
    ];
    const text = await assemblePrompt(
      context({ artifactProblems: problems, takeover: [{ provider: "codex", resumed: false, durationMs: 1_000, detail: "x" }] }),
    );
    expect(text).toContain("## Files from earlier results");
    expect(text).toContain(
      "- `docs/spec.md`: its checksum differs from the listed one; a later step may have changed it on purpose, so check it before you rely on it",
    );
    expect(text).toContain("- `out/gone.md`: not in the run folder");
    expect(text).toContain("- and 2 more");
    expect(text.indexOf("## Outward actions")).toBeLessThan(text.indexOf("## Files from earlier results"));
    expect(text.indexOf("## Files from earlier results")).toBeLessThan(text.indexOf("## An earlier try of this step"));
    expect(await assemblePrompt(context({ artifactProblems: [] }))).not.toContain("## Files from earlier results");
  });

  it("requires the outward-action log in the run folder (NG12)", async () => {
    const text = await assemblePrompt(context({}));
    expect(text).toContain("in `actions.log` at the root of the run folder");
    expect(text).toContain("`<UTC time> | implement.api | <action> | <target> | start`");
    expect(text).toContain("`<UTC time> | implement.api | <action> | <target> | done | <short result or link>`");
    expect(text).toContain("never repeat an action already recorded as `done`");
    expect(text).toContain("check the target's real state");
    expect(text).toContain("`actions.log` is append-only: never edit or delete a line");
    expect(text).toContain("`<UTC time> | implement.api | <action> | <target> | correction | <what was wrong>`");
    expect(text).toContain('captured explicitly (for example `cmd; echo "exit=$?"`), not from shell-specific variables such as `PIPESTATUS`');
  });

  it("passes outputs as files with checksums, and says FAILED is final (NG11, NG14)", async () => {
    const text = await assemblePrompt(context({}));
    expect(text).toContain("give each file's path and SHA-256 checksum");
    expect(text).toContain("one file per line: the path relative to the run folder in backticks, then `sha256:` and the 64 hex digits of its checksum");
    expect(text).toContain("a missing file or a different checksum makes the result invalid");
    expect(text).toContain("Never paste the content of those files into `result.md`");
    expect(text).toContain("Ginkgo does not retry it: the run ends FAILED with your report");
  });

  it("keeps a NEEDS_HUMAN result to the clean question, with evidence in a run-folder file (F1, D2)", async () => {
    const text = await assemblePrompt(context({}));
    expect(text).toContain("When the outcome is `DONE`, `NO_OP` or `FAILED`: start with the outcome");
    expect(text).toContain("When the outcome is `NEEDS_HUMAN`: everything before the JSON block is the question the user reads, and nothing else.");
    expect(text).toContain('Do not include run folder or attempt directory paths, checksums, command logs, or sections such as "What I did" or "Evidence".');
    expect(text).toContain("Write that evidence to a file in the run folder instead");
    expect(text).toContain("except in a `NEEDS_HUMAN` question, give each file's path and SHA-256 checksum");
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
