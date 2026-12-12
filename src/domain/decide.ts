// Deciding an attempt's structured outcome from the agent's decision (A2): which fields each step type may
// return, replan budget, the set rules of `workspaces` (MR2) and the plan graph. Git checks (step branch,
// integration branches, delivery) follow in the use case. Every rejection is INVALID_OUTPUT with a reason the
// next attempt reads in attempts.md.
import { graphProblems, type GraphContext } from "./graph.ts";
import { InvalidResult, type AgentDecision, type PlanNode, type WorkspaceRequest } from "./result.ts";

export type StepType = "plan" | "task" | "synthesis" | "resolve";

/** What a declared workspace is compared by once the run has its set (base commits are resolved by the worker). */
export interface WorkspaceIdentity {
  repository: string;
  base_branch: string;
  integration_branch: string;
}

export interface DecideContext {
  type: StepType;
  replansLeft: number;
  /** The run's workspaces in `workspaces` order; empty while the run has none. */
  runWorkspaces: readonly WorkspaceIdentity[];
  graph: Omit<GraphContext, "repositories">;
}

export type Decided =
  | { outcome: "DONE"; nodes?: PlanNode[]; stage_result?: "PASS" | "NO_OP"; workspaces?: WorkspaceRequest[] }
  | { outcome: "NO_OP" }
  | { outcome: "NEEDS_HUMAN" }
  | { outcome: "FAILED" };

function reject(problem: string): never {
  throw new InvalidResult(problem);
}

/** The set rules the server also checks (protocol.md §7a): unique repositories, one integration branch name. */
export function workspaceSetProblems(workspaces: readonly WorkspaceRequest[]): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const ws of workspaces) {
    if (seen.has(ws.repository)) problems.push(`repository ${JSON.stringify(ws.repository)} appears twice`);
    seen.add(ws.repository);
  }
  const names = [...new Set(workspaces.map((ws) => ws.integration_branch))];
  if (names.length > 1) problems.push(`every repository must use the same integration_branch, got ${names.map((n) => JSON.stringify(n)).join(", ")}`);
  return problems;
}

/** The same set as the run's: the same repositories with the same base and integration branches (order free). */
function sameSet(declared: readonly WorkspaceRequest[], run: readonly WorkspaceIdentity[]): boolean {
  if (declared.length !== run.length) return false;
  const byRepository = new Map(run.map((ws) => [ws.repository, ws]));
  return declared.every((ws) => {
    const existing = byRepository.get(ws.repository);
    return existing !== undefined && existing.base_branch === ws.base_branch && existing.integration_branch === ws.integration_branch;
  });
}

function checkNodes(nodes: PlanNode[], ctx: DecideContext, created: readonly WorkspaceRequest[]): void {
  const repositories = new Set([...ctx.runWorkspaces.map((ws) => ws.repository), ...created.map((ws) => ws.repository)]);
  const problems = graphProblems(nodes, { ...ctx.graph, repositories });
  if (problems.length > 0) reject(`the returned graph is invalid: ${problems.join("; ")}`);
}

/** The workspaces this decision creates: none when the run already has exactly this set. */
function createdWorkspaces(decision: AgentDecision, ctx: DecideContext): WorkspaceRequest[] | undefined {
  const declared = decision.workspaces;
  if (!declared) return undefined;
  const problems = workspaceSetProblems(declared);
  if (problems.length > 0) reject(`the returned workspaces are invalid: ${problems.join("; ")}`);
  if (ctx.runWorkspaces.length === 0) return declared;
  if (!sameSet(declared, ctx.runWorkspaces))
    reject(
      "the run's workspaces are already set and cannot change; do not return `workspaces`. If the task needs a repository the run does not have, that is a change of scope: return NEEDS_HUMAN",
    );
  return undefined;
}

function decideSynthesis(decision: AgentDecision, ctx: DecideContext): Decided {
  const nodes = decision.nodes ?? [];
  if (decision.outcome !== "DONE") {
    if (nodes.length > 0 || decision.stage_result || decision.workspaces)
      reject(`outcome ${decision.outcome} must not carry nodes, stage_result or workspaces`);
    return { outcome: decision.outcome };
  }
  if (nodes.length > 0 === (decision.stage_result !== undefined))
    reject("a synthesis DONE returns exactly one of: a non-empty `nodes` (replan) or `stage_result`");
  const workspaces = createdWorkspaces(decision, ctx);
  if (nodes.length > 0) {
    if (ctx.replansLeft <= 0) reject("no replans are left; return stage_result instead of nodes");
    checkNodes(nodes, ctx, workspaces ?? []);
    return { outcome: "DONE", nodes, ...(workspaces ? { workspaces } : {}) };
  }
  return { outcome: "DONE", ...(decision.stage_result ? { stage_result: decision.stage_result } : {}), ...(workspaces ? { workspaces } : {}) };
}

export function decide(decision: AgentDecision, ctx: DecideContext): Decided {
  if (ctx.type === "synthesis") return decideSynthesis(decision, ctx);
  if (decision.stage_result !== undefined) reject(`a ${ctx.type} step must not return stage_result`);
  if (decision.workspaces !== undefined) reject(`a ${ctx.type} step must not return workspaces; only a synthesis does`);
  const nodes = decision.nodes ?? [];
  if (ctx.type !== "plan") {
    if (nodes.length > 0) reject(`a ${ctx.type} step must not return nodes`);
    return decision.outcome === "DONE" ? { outcome: "DONE" } : { outcome: decision.outcome };
  }
  if (decision.outcome !== "DONE") {
    if (nodes.length > 0) reject(`outcome ${decision.outcome} must not carry nodes`);
    return { outcome: decision.outcome };
  }
  checkNodes(nodes, ctx, []);
  return { outcome: "DONE", nodes };
}
