// Validation of the graph a plan (or a replanning synthesis) returns (A2, workflows.md, protocol.md §6):
// ids match the node pattern and are unique; they collide neither with existing steps of the stage nor with
// reserved ids (`lock`, `<synthesis>-<n>` replans; `.resolve-<n>` cannot match the node pattern); depends_on
// stays within the stage and never names a synthesis; no cycles; actions come from the version's catalogue;
// at most max_plan_steps nodes; code-writing nodes only once the run has (or gets) a workspace.
import type { PlanNode } from "./result.ts";

export interface GraphContext {
  /** Local ids of the stage's declared steps (index.yaml), synthesis included. */
  declared: readonly string[];
  /** Local id of the stage's declared synthesis. */
  synthesisId: string;
  /** Local ids of other steps that already exist in the stage (plan nodes, replans, resolves). */
  existing: readonly string[];
  catalogue: ReadonlySet<string>;
  maxNodes: number;
  /** Whether code-writing nodes can run: the run has a workspace, or this result creates it. */
  workspaceAvailable: boolean;
}

function isSynthesisId(id: string, synthesisId: string): boolean {
  return id === synthesisId || new RegExp(`^${synthesisId.replace(/[-]/g, "\\-")}-[0-9]+$`).test(id);
}

function findCycle(nodes: readonly PlanNode[]): string[] | null {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const state = new Map<string, "visiting" | "done">();
  const path: string[] = [];
  const visit = (id: string): string[] | null => {
    if (state.get(id) === "done") return null;
    if (state.get(id) === "visiting") return [...path.slice(path.indexOf(id)), id];
    state.set(id, "visiting");
    path.push(id);
    for (const dep of byId.get(id)?.depends_on ?? []) {
      if (!byId.has(dep)) continue;
      const cycle = visit(dep);
      if (cycle) return cycle;
    }
    path.pop();
    state.set(id, "done");
    return null;
  };
  for (const node of nodes) {
    const cycle = visit(node.id);
    if (cycle) return cycle;
  }
  return null;
}

/** Problems with `nodes`, in a form an agent can act on; empty when the graph is valid. */
export function graphProblems(nodes: readonly PlanNode[], ctx: GraphContext): string[] {
  const problems: string[] = [];
  if (nodes.length > ctx.maxNodes) problems.push(`${nodes.length} nodes exceed the limit of ${ctx.maxNodes}`);
  const taken = new Set([...ctx.declared, ...ctx.existing]);
  const seen = new Set<string>();
  for (const node of nodes) {
    if (seen.has(node.id)) problems.push(`node id ${node.id} is used twice`);
    seen.add(node.id);
    if (node.id === "lock") problems.push("node id lock is reserved");
    else if (isSynthesisId(node.id, ctx.synthesisId)) problems.push(`node id ${node.id} is reserved for the stage synthesis and its replans`);
    else if (taken.has(node.id)) problems.push(`node id ${node.id} collides with an existing step of the stage`);
    for (const action of node.actions)
      if (!ctx.catalogue.has(action)) problems.push(`node ${node.id} uses action ${action}, which is not in this workflow version's catalogue`);
    if (node.writes_code && !ctx.workspaceAvailable)
      problems.push(`node ${node.id} writes code, but the run has no workspace yet (a synthesis must return one first)`);
  }
  const dependable = new Set([...ctx.declared, ...ctx.existing, ...seen].filter((id) => !isSynthesisId(id, ctx.synthesisId)));
  for (const node of nodes) {
    for (const dep of node.depends_on) {
      if (isSynthesisId(dep, ctx.synthesisId)) problems.push(`node ${node.id} depends on the synthesis ${dep}`);
      else if (dep === node.id) problems.push(`node ${node.id} depends on itself`);
      else if (!dependable.has(dep)) problems.push(`node ${node.id} depends on unknown step ${dep}`);
    }
  }
  const cycle = findCycle(nodes);
  if (cycle) problems.push(`depends_on has a cycle: ${cycle.join(" -> ")}`);
  return problems;
}
