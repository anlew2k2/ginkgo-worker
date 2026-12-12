// Deciding an attempt's structured outcome from the agent's decision (A2): which fields each step type may
// return, the replan budget and the plan graph. Every rejection is INVALID_OUTPUT with a reason the next attempt
// reads in attempts.md.
import { graphProblems, type GraphContext } from "./graph.ts";
import { InvalidResult, type AgentDecision, type PlanNode } from "./result.ts";

export type StepType = "plan" | "task" | "synthesis";

export interface DecideContext {
  type: StepType;
  replansLeft: number;
  graph: GraphContext;
}

export type Decided =
  | { outcome: "DONE"; nodes?: PlanNode[]; stage_result?: "PASS" | "NO_OP"; finish_run?: true }
  | { outcome: "NO_OP" }
  | { outcome: "NEEDS_HUMAN" }
  | { outcome: "FAILED" };

function reject(problem: string): never {
  throw new InvalidResult(problem);
}

function checkNodes(nodes: PlanNode[], ctx: DecideContext): void {
  const problems = graphProblems(nodes, ctx.graph);
  if (problems.length > 0) reject(`the returned graph is invalid: ${problems.join("; ")}`);
}

function decideSynthesis(decision: AgentDecision, ctx: DecideContext): Decided {
  const nodes = decision.nodes ?? [];
  if (decision.outcome !== "DONE") {
    if (nodes.length > 0 || decision.stage_result || decision.finish_run)
      reject(`outcome ${decision.outcome} must not carry nodes, stage_result or finish_run`);
    return { outcome: decision.outcome };
  }
  if (decision.finish_run && decision.stage_result === undefined)
    reject('finish_run ends the run and needs a stage_result: return `"stage_result": "NO_OP"` (or PASS) with it, not nodes');
  if (nodes.length > 0 === (decision.stage_result !== undefined))
    reject("a synthesis DONE returns exactly one of: a non-empty `nodes` (replan) or `stage_result`");
  if (nodes.length > 0) {
    if (ctx.replansLeft <= 0) reject("no replans are left; return stage_result instead of nodes");
    checkNodes(nodes, ctx);
    return { outcome: "DONE", nodes };
  }
  return {
    outcome: "DONE",
    ...(decision.stage_result ? { stage_result: decision.stage_result } : {}),
    ...(decision.finish_run ? { finish_run: true as const } : {}),
  };
}

export function decide(decision: AgentDecision, ctx: DecideContext): Decided {
  if (ctx.type === "synthesis") return decideSynthesis(decision, ctx);
  if (decision.stage_result !== undefined) reject(`a ${ctx.type} step must not return stage_result`);
  if (decision.finish_run) reject(`a ${ctx.type} step must not return finish_run; only a synthesis can end the run`);
  const nodes = decision.nodes ?? [];
  if (ctx.type !== "plan") {
    if (nodes.length > 0) reject(`a ${ctx.type} step must not return nodes`);
    return decision.outcome === "DONE" ? { outcome: "DONE" } : { outcome: decision.outcome };
  }
  if (decision.outcome !== "DONE") {
    if (nodes.length > 0) reject(`outcome ${decision.outcome} must not carry nodes`);
    return { outcome: decision.outcome };
  }
  checkNodes(nodes, ctx);
  return { outcome: "DONE", nodes };
}
