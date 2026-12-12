import { describe, expect, it } from "vitest";
import { decide, type DecideContext } from "./decide.ts";
import { graphProblems, type GraphContext } from "./graph.ts";
import type { PlanNode } from "./result.ts";

const node = (id: string, extra: Partial<PlanNode> = {}): PlanNode => ({ id, content: `Do ${id}`, depends_on: [], writes_code: false, actions: [], ...extra });
const graph: GraphContext = {
  declared: ["plan", "lint", "synthesis"],
  synthesisId: "synthesis",
  existing: [],
  catalogue: new Set(["review-diff", "ask-human"]),
  maxNodes: 4,
  repositories: new Set(["git@h:acme/api.git", "git@h:acme/web.git"]),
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
    ["self dependency", [node("a", { depends_on: ["a"] })], "depends on itself"],
    ["cycle", [node("a", { depends_on: ["b"] }), node("b", { depends_on: ["c"] }), node("c", { depends_on: ["a"] })], "cycle: a -> b -> c -> a"],
    ["unknown action", [node("a", { actions: ["deploy"] })], "not in this workflow version's catalogue"],
    ["too many nodes", [node("a"), node("b"), node("c"), node("d"), node("e")], "exceed the limit of 4"],
  ])("rejects %s", (_name, nodes, message) => {
    expect(graphProblems(nodes, { ...graph, existing: ["old"] }).join("; ")).toContain(message);
  });

  it("rejects code-writing nodes before the run has workspaces", () => {
    expect(graphProblems([node("a", { writes_code: true, repository: "r" })], { ...graph, repositories: new Set() }).join()).toContain("no workspaces yet");
  });

  it("requires repository exactly on code-writing nodes, naming a repository of the run (MR4)", () => {
    const api = "git@h:acme/api.git";
    expect(
      graphProblems([node("a", { writes_code: true, repository: api }), node("b", { writes_code: true, repository: "git@h:acme/web.git" })], graph),
    ).toEqual([]);
    const missing = graphProblems([node("a", { writes_code: true })], graph).join();
    expect(missing).toContain("must name the one repository it changes");
    expect(missing).toContain(JSON.stringify(api));
    const unknown = graphProblems([node("a", { writes_code: true, repository: "git@h:acme/other.git" })], graph).join();
    expect(unknown).toContain("not a repository of the run; use one of");
    expect(graphProblems([node("a", { repository: api })], graph).join()).toContain("does not write code; drop `repository`");
  });

  it("allows depending on an existing resolve step", () => {
    expect(graphProblems([node("a", { depends_on: ["api.resolve-1"] })], { ...graph, existing: ["api", "api.resolve-1"] })).toEqual([]);
  });
});

const { repositories: _repositories, ...graphWithoutRepositories } = graph;
const ctx = (type: DecideContext["type"], extra: Partial<DecideContext> = {}): DecideContext => ({
  type,
  replansLeft: 1,
  runWorkspaces: [],
  graph: graphWithoutRepositories,
  ...extra,
});
const API = { repository: "git@h:acme/api.git", base_branch: "main", integration_branch: "feature/x" };
const WEB = { repository: "git@h:acme/web.git", base_branch: "develop", integration_branch: "feature/x" };

describe("decide", () => {
  it("passes plan nodes through and allows an empty plan", () => {
    expect(decide({ outcome: "DONE", nodes: [node("a")] }, ctx("plan"))).toEqual({ outcome: "DONE", nodes: [node("a")] });
    expect(decide({ outcome: "DONE" }, ctx("plan"))).toEqual({ outcome: "DONE", nodes: [] });
  });

  it("rejects fields a step type may not return", () => {
    expect(() => decide({ outcome: "DONE", stage_result: "PASS" }, ctx("plan"))).toThrow("must not return stage_result");
    expect(() => decide({ outcome: "DONE", nodes: [node("a")] }, ctx("task"))).toThrow("must not return nodes");
    expect(() => decide({ outcome: "DONE", workspaces: [API] }, ctx("resolve"))).toThrow("only a synthesis");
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

  it("lets a synthesis create the workspaces, and replan code-writing nodes in them", () => {
    const workspaces = [API, WEB];
    expect(decide({ outcome: "DONE", stage_result: "PASS", workspaces }, ctx("synthesis"))).toEqual({ outcome: "DONE", stage_result: "PASS", workspaces });
    const nodes = [node("w", { writes_code: true, repository: WEB.repository })];
    expect(decide({ outcome: "DONE", nodes, workspaces }, ctx("synthesis"))).toMatchObject({ workspaces, nodes });
    expect(() => decide({ outcome: "DONE", nodes }, ctx("synthesis"))).toThrow("no workspaces yet");
    expect(() => decide({ outcome: "DONE", nodes, workspaces: [API] }, ctx("synthesis"))).toThrow("not a repository of the run");
  });

  it("checks the set rules: unique repositories and one integration branch name", () => {
    expect(() => decide({ outcome: "DONE", stage_result: "PASS", workspaces: [API, API] }, ctx("synthesis"))).toThrow("appears twice");
    expect(() => decide({ outcome: "DONE", stage_result: "PASS", workspaces: [API, { ...WEB, integration_branch: "feature/y" }] }, ctx("synthesis"))).toThrow(
      "same integration_branch",
    );
  });

  it("ignores workspaces equal to the run's set (in any order) and rejects a different set", () => {
    const runWorkspaces = [API, WEB];
    expect(decide({ outcome: "DONE", stage_result: "PASS", workspaces: [WEB, API] }, ctx("synthesis", { runWorkspaces }))).toEqual({
      outcome: "DONE",
      stage_result: "PASS",
    });
    for (const workspaces of [[API], [API, { ...WEB, base_branch: "main" }], [API, WEB, { ...WEB, repository: "git@h:acme/docs.git" }]]) {
      expect(() => decide({ outcome: "DONE", stage_result: "PASS", workspaces }, ctx("synthesis", { runWorkspaces }))).toThrow("change of scope");
    }
  });

  it("validates plan node repositories against the run's workspaces", () => {
    const runWorkspaces = [API];
    expect(decide({ outcome: "DONE", nodes: [node("a", { writes_code: true, repository: API.repository })] }, ctx("plan", { runWorkspaces }))).toMatchObject({
      outcome: "DONE",
    });
    expect(() => decide({ outcome: "DONE", nodes: [node("a", { writes_code: true, repository: WEB.repository })] }, ctx("plan", { runWorkspaces }))).toThrow(
      "not a repository of the run",
    );
  });
});
