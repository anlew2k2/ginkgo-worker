// Deciding an attempt's structured outcome from the agent's decision (A2): which fields each step type may
// return, replan budget, and the plan graph. Git checks (step branch, integration branch, delivery) follow in
// the use case. Every rejection is INVALID_OUTPUT with a reason the next attempt reads in attempts.md.
import { graphProblems, type GraphContext } from "./graph.ts";
import { InvalidResult, type AgentDecision, type PlanNode, type WorkspaceRequest } from "./result.ts";

export type StepType = "plan" | "task" | "synthesis" | "resolve";

export interface DecideContext {
  type: StepType;
  replansLeft: number;
  /** The run's workspace, if it has one. */
  runWorkspace: { repository: string; base_branch: string; integration_branch: string } | null;
  graph: Omit<GraphContext, "workspaceAvailable">;
}

export type Decided =
  | { outcome: "DONE"; nodes?: PlanNode[]; stage_result?: "PASS" | "NO_OP"; workspace?: WorkspaceRequest }
  | { outcome: "NO_OP" }
  | { outcome: "NEEDS_HUMAN" }
  | { outcome: "FAILED" };

function reject(problem: string): never {
  throw new InvalidResult(problem);
}

function sameWorkspace(a: WorkspaceRequest, b: NonNullable<DecideContext["runWorkspace"]>): boolean {
  return a.repository === b.repository && a.base_branch === b.base_branch && a.integration_branch === b.integration_branch;
}

function checkNodes(nodes: PlanNode[], ctx: DecideContext, createsWorkspace: boolean): void {
  const problems = graphProblems(nodes, { ...ctx.graph, workspaceAvailable: ctx.runWorkspace !== null || createsWorkspace });
  if (problems.length > 0) reject(`the returned graph is invalid: ${problems.join("; ")}`);
}

function decideSynthesis(decision: AgentDecision, ctx: DecideContext): Decided {
  const nodes = decision.nodes ?? [];
  if (decision.outcome !== "DONE") {
    if (nodes.length > 0 || decision.stage_result || decision.workspace) reject(`outcome ${decision.outcome} must not carry nodes, stage_result or workspace`);
    return { outcome: decision.outcome };
  }
  if (nodes.length > 0 === (decision.stage_result !== undefined))
    reject("a synthesis DONE returns exactly one of: a non-empty `nodes` (replan) or `stage_result`");
  let workspace = decision.workspace;
  if (workspace && ctx.runWorkspace) {
    if (!sameWorkspace(workspace, ctx.runWorkspace)) reject("the run already has a workspace; do not return another one");
    workspace = undefined;
  }
  if (nodes.length > 0) {
    if (ctx.replansLeft <= 0) reject("no replans are left; return stage_result instead of nodes");
    checkNodes(nodes, ctx, workspace !== undefined);
    return { outcome: "DONE", nodes, ...(workspace ? { workspace } : {}) };
  }
  return { outcome: "DONE", ...(decision.stage_result ? { stage_result: decision.stage_result } : {}), ...(workspace ? { workspace } : {}) };
}

export function decide(decision: AgentDecision, ctx: DecideContext): Decided {
  if (ctx.type === "synthesis") return decideSynthesis(decision, ctx);
  if (decision.stage_result !== undefined) reject(`a ${ctx.type} step must not return stage_result`);
  if (decision.workspace !== undefined) reject(`a ${ctx.type} step must not return workspace; only a synthesis does`);
  const nodes = decision.nodes ?? [];
  if (ctx.type !== "plan") {
    if (nodes.length > 0) reject(`a ${ctx.type} step must not return nodes`);
    return decision.outcome === "DONE" ? { outcome: "DONE" } : { outcome: decision.outcome };
  }
  if (decision.outcome !== "DONE") {
    if (nodes.length > 0) reject(`outcome ${decision.outcome} must not carry nodes`);
    return { outcome: decision.outcome };
  }
  checkNodes(nodes, ctx, false);
  return { outcome: "DONE", nodes };
}
