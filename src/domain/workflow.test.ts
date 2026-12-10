import { describe, expect, it } from "vitest";
import { actionCatalogue, decodeWorkflowIndex, isSafeRelativePath, workflowFileSet, workflowHash } from "./workflow.ts";

describe("workflowHash", () => {
  it("matches the protocol.md test vector", () => {
    const files = new Map([
      ["b/c.md", Buffer.from("hello\n")],
      ["a.md", Buffer.from("A")],
    ]);
    expect(workflowHash(files)).toBe("sha256:74b03859c40fa29d9596a87bb34f6ba21749578ffc4243434e2b413d5999f7eb");
  });

  it("counts bytes, not characters", () => {
    const a = workflowHash(new Map([["x.md", Buffer.from("é")]]));
    const b = workflowHash(new Map([["x.md", Buffer.from("e")]]));
    expect(a).not.toBe(b);
  });
});

describe("workflow index", () => {
  const index = decodeWorkflowIndex({
    actions: ["ask-human"],
    stages: [
      {
        id: "implement",
        instruction: "stages/implement.md",
        steps: [
          { id: "plan", type: "plan", instruction: "steps/plan.md" },
          { id: "lint", type: "task", depends_on: ["plan"], instruction: "steps/lint.md", actions: ["run-lint"] },
          { id: "synthesis", type: "synthesis", instruction: "steps/synthesis.md", actions: ["review-diff", "run-lint"] },
        ],
      },
    ],
  });

  it("builds the catalogue and the sorted file set", () => {
    expect([...actionCatalogue(index)].toSorted()).toEqual(["ask-human", "review-diff", "run-lint"]);
    expect(workflowFileSet(index)).toEqual([
      "README.md",
      "actions/ask-human.md",
      "actions/review-diff.md",
      "actions/run-lint.md",
      "index.yaml",
      "stages/implement.md",
      "steps/lint.md",
      "steps/plan.md",
      "steps/synthesis.md",
    ]);
  });

  it("refuses paths that leave the version folder", () => {
    expect(isSafeRelativePath("../x.md")).toBe(false);
    expect(isSafeRelativePath("/etc/passwd")).toBe(false);
    expect(isSafeRelativePath("a//b.md")).toBe(false);
    expect(() => decodeWorkflowIndex({ stages: [{ id: "s", instruction: "../s.md", steps: [] }] })).toThrow("relative path");
  });
});
