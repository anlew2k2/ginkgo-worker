import { describe, expect, it } from "vitest";
import { attemptSeq, entryFor, parseFixtureScript } from "./script.ts";

describe("fixture script", () => {
  const task = "Do it.\n\n```ginkgo-fixture\nsteps:\n  impl.plan:\n    - {fail: PROVIDER}\n    - outcome: DONE\n      nodes: [{id: a, content: x}]\n```\n";

  it("picks the entry of the attempt and repeats the last one", () => {
    const script = parseFixtureScript(task);
    expect(entryFor(script, "impl.plan", 1)).toMatchObject({ fail: "PROVIDER" });
    expect(entryFor(script, "impl.plan", 2)).toMatchObject({ outcome: "DONE", nodes: [{ id: "a", content: "x" }] });
    expect(entryFor(script, "impl.plan", 5)).toMatchObject({ outcome: "DONE" });
    expect(entryFor(script, "impl.other", 1)).toBeNull();
  });

  it("counts earlier attempts from attempts.md", () => {
    expect(attemptSeq("# Earlier attempts\n\n_None._\n")).toBe(1);
    expect(attemptSeq("# Earlier attempts\n\n- Attempt 1 — FAILED (INVALID_OUTPUT): x\n- Attempt 2 — NEEDS_HUMAN: -\n")).toBe(3);
  });

  it("reads workspaces as a list of repositories", () => {
    const script = parseFixtureScript(
      "```ginkgo-fixture\nsteps:\n  intake.synthesis:\n    - workspaces:\n        - {repository: /o/api.git, base_branch: main, integration_branch: f}\n        - {repository: /o/web.git, base_branch: main, integration_branch: f}\n```\n",
    );
    expect(entryFor(script, "intake.synthesis", 1)?.workspaces?.map((w) => w.repository)).toEqual(["/o/api.git", "/o/web.git"]);
  });

  it("treats a task without a block as having no script", () => {
    expect(parseFixtureScript("plain task")).toEqual({ steps: {} });
  });
});
