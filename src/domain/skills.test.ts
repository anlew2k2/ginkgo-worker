import { describe, expect, it } from "vitest";
import { actionScope } from "./skills.ts";

describe("actionScope", () => {
  it("reads the first sentence of an opening `Applies to:` line", () => {
    const skill =
      "# Go Code Convention (fixed skill)\n\nApplies to: new and changed Go code in this run — how the code is written. Skip it otherwise.\n\n## Purpose\n";
    expect(actionScope(skill)).toBe("new and changed Go code in this run — how the code is written.");
  });

  it("keeps a scope without a sentence end whole", () => {
    expect(actionScope("# T\nApplies to: SQL against PostgreSQL")).toBe("SQL against PostgreSQL");
  });

  it("treats an action without an opening scope line as a contract", () => {
    expect(actionScope("# Evidence\n\nEvidence is something that can be checked again.")).toBeNull();
    const late = ["# X", "a", "b", "c", "d", "e", "Applies to: too late."].join("\n");
    expect(actionScope(late)).toBeNull();
  });

  it("caps a long scope", () => {
    const scope = actionScope(`# T\nApplies to: ${"x".repeat(400)}`);
    expect(scope?.length).toBe(300);
  });
});
