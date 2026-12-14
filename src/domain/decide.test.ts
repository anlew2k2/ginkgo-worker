import { describe, expect, it } from "vitest";
import { decide, type DecideContext } from "./decide.ts";
import { graphProblems, type GraphContext } from "./graph.ts";
import type { PlanNode } from "./result.ts";

const node = (id: string, extra: Partial<PlanNode> = {}): PlanNode => ({ id, content: `Do ${id}`, depends_on: [], actions: [], ...extra });
const graph: GraphContext = {
  declared: ["plan", "lint", "synthesis"],
  synthesisId: "synthesis",
  existing: [],
  catalogue: new Set(["review-diff", "ask-human"]),
  maxNodes: 4,
};

describe("graphProblems", () => {
  it("accepts a valid graph with dependencies on declared steps and other nodes", () => {
    expect(graphProblems([node("a", { depends_on: ["plan", "lint"] }), node("b", { depends_on: ["a"], actions: ["review-diff"] })], graph)).toEqual([]);
  });

  it.each([
    ["duplicate ids", [node("a"), node("a")], "used twice"],
    ["collision with a declared step", [node("lint")], "collides with an existing step"],
    ["collision with an existing node", [node("old")], "collides with an existing step"],
    ["reserved lock", [node("lock")], "lock is reserved"],
    ["reserved synthesis replan id", [node("synthesis-2")], "reserved for the stage synthesis"],
    ["the synthesis id itself", [node("synthesis")], "reserved for the stage synthesis"],
    ["dependency on a synthesis", [node("a", { depends_on: ["synthesis-1"] })], "depends on the synthesis"],
    ["unknown dependency", [node("a", { depends_on: ["ghost"] })], "unknown step ghost"],
    ["stage-prefixed dependency", [node("a", { depends_on: ["check.acceptance"] })], "without the stage prefix"],
    ["self dependency", [node("a", { depends_on: ["a"] })], "depends on itself"],
    ["cycle", [node("a", { depends_on: ["b"] }), node("b", { depends_on: ["c"] }), node("c", { depends_on: ["a"] })], "cycle: a -> b -> c -> a"],
    ["unknown action", [node("a", { actions: ["deploy"] })], "not in this workflow version's catalogue"],
    ["too many nodes", [node("a"), node("b"), node("c"), node("d"), node("e")], "exceed the limit of 4"],
  ])("rejects %s", (_name, nodes, message) => {
    expect(graphProblems(nodes, { ...graph, existing: ["old"] }).join("; ")).toContain(message);
  });

  it("allows depending on existing nodes of the stage", () => {
    expect(graphProblems([node("a", { depends_on: ["api"] })], { ...graph, existing: ["api"] })).toEqual([]);
  });
});

const ctx = (type: DecideContext["type"], extra: Partial<DecideContext> = {}): DecideContext => ({ type, replansLeft: 1, graph, ...extra });

describe("decide", () => {
  it("passes plan nodes through and allows an empty plan", () => {
    expect(decide({ outcome: "DONE", nodes: [node("a")] }, ctx("plan"))).toEqual({ outcome: "DONE", nodes: [node("a")] });
    expect(decide({ outcome: "DONE" }, ctx("plan"))).toEqual({ outcome: "DONE", nodes: [] });
  });

  it("rejects fields a step type may not return", () => {
    expect(() => decide({ outcome: "DONE", stage_result: "PASS" }, ctx("plan"))).toThrow("must not return stage_result");
    expect(() => decide({ outcome: "DONE", nodes: [node("a")] }, ctx("task"))).toThrow("must not return nodes");
    expect(() => decide({ outcome: "DONE", stage_result: "PASS" }, ctx("task"))).toThrow("must not return stage_result");
    expect(() => decide({ outcome: "NO_OP", nodes: [node("a")] }, ctx("plan"))).toThrow("must not carry nodes");
  });

  it("requires exactly one of nodes or stage_result on a synthesis DONE", () => {
    expect(() => decide({ outcome: "DONE" }, ctx("synthesis"))).toThrow("exactly one of");
    expect(() => decide({ outcome: "DONE", stage_result: "PASS", nodes: [node("a")] }, ctx("synthesis"))).toThrow("exactly one of");
    expect(decide({ outcome: "DONE", stage_result: "PASS" }, ctx("synthesis"))).toEqual({ outcome: "DONE", stage_result: "PASS" });
    expect(decide({ outcome: "NO_OP" }, ctx("synthesis"))).toEqual({ outcome: "NO_OP" });
  });

  it("replans only while replans are left", () => {
    expect(decide({ outcome: "DONE", nodes: [node("fix")] }, ctx("synthesis"))).toEqual({ outcome: "DONE", nodes: [node("fix")] });
    expect(() => decide({ outcome: "DONE", nodes: [node("fix")] }, ctx("synthesis", { replansLeft: 0 }))).toThrow("no replans are left");
  });

  it("lets only a synthesis DONE with a stage_result end the run (finish_run)", () => {
    expect(decide({ outcome: "DONE", stage_result: "NO_OP", finish_run: true }, ctx("synthesis"))).toEqual({
      outcome: "DONE",
      stage_result: "NO_OP",
      finish_run: true,
    });
    expect(decide({ outcome: "DONE", stage_result: "PASS", finish_run: true }, ctx("synthesis"))).toMatchObject({ finish_run: true });
    expect(() => decide({ outcome: "DONE", nodes: [node("a")], finish_run: true }, ctx("synthesis"))).toThrow("needs a stage_result");
    expect(() => decide({ outcome: "NO_OP", finish_run: true }, ctx("synthesis"))).toThrow("must not carry nodes, stage_result or finish_run");
    expect(() => decide({ outcome: "DONE", finish_run: true }, ctx("plan"))).toThrow("only a synthesis can end the run");
    expect(() => decide({ outcome: "DONE", finish_run: true }, ctx("task"))).toThrow("only a synthesis can end the run");
  });
});
