// The checks of protocol.md §7a and §8 that the fake engine applies before it changes anything (API 2.0, backlog/05a
// §3): set rules of `workspaces`, intent matching, node `repository`, `git.branches_delivered`, and MERGE shape.
// Each returns the error the real server answers with, or null.
import { ApiError } from "../../src/client/api.ts";
import type { components } from "../../src/client/generated/openapi.ts";

type S = components["schemas"];

export function invalidRequest(message: string): ApiError {
  return new ApiError(400, "INVALID_REQUEST", message);
}

export function sameWorkspace(a: S["Workspace"], b: S["Workspace"]): boolean {
  return a.repository === b.repository && a.base_branch === b.base_branch && a.base_commit === b.base_commit && a.integration_branch === b.integration_branch;
}

export function sameSet(a: readonly S["Workspace"][], b: readonly S["Workspace"][]): boolean {
  return a.length === b.length && a.every((ws, i) => b[i] !== undefined && sameWorkspace(ws, b[i]));
}

/** Set rules (400): 1-20 entries, unique repositories, one integration branch name, never `ginkgo` or under `ginkgo/`. */
export function setRuleError(workspaces: readonly S["Workspace"][]): ApiError | null {
  if (workspaces.length === 0 || workspaces.length > 20) return invalidRequest("workspaces must have 1 to 20 entries");
  if (new Set(workspaces.map((ws) => ws.repository)).size !== workspaces.length) return invalidRequest("a repository appears twice");
  const names = new Set(workspaces.map((ws) => ws.integration_branch));
  if (names.size !== 1) return invalidRequest("entries name different integration branches");
  const name = workspaces[0]?.integration_branch ?? "";
  if (name === "ginkgo" || name.startsWith("ginkgo/")) return invalidRequest("the integration branch is under ginkgo/");
  return null;
}

/** Node rules of protocol.md §6 (MR4): `repository` iff `writes_code`, naming a repository of the run or of this completion. */
export function nodeRuleError(nodes: readonly S["Node"][], repositories: ReadonlySet<string>): ApiError | null {
  for (const node of nodes) {
    if (node.writes_code && node.repository === undefined) return invalidRequest(`node ${node.id} writes code without a repository`);
    if (!node.writes_code && node.repository !== undefined) return invalidRequest(`node ${node.id} has a repository but does not write code`);
    if (node.repository !== undefined && !repositories.has(node.repository)) return invalidRequest(`node ${node.id} names an unknown repository`);
  }
  return null;
}

/** `git.branches_delivered` (H9): repositories of the run, once each, on the run's integration branch. */
export function deliveredRuleError(delivered: readonly S["BranchDelivered"][], workspaces: readonly S["Workspace"][]): ApiError | null {
  if (delivered.length === 0) return invalidRequest("branches_delivered must not be empty");
  const seen = new Set<string>();
  for (const entry of delivered) {
    const ws = workspaces.find((w) => w.repository === entry.repository);
    if (!ws) return invalidRequest(`branches_delivered names ${entry.repository}, not a repository of the run`);
    if (seen.has(entry.repository)) return invalidRequest(`branches_delivered names ${entry.repository} twice`);
    if (entry.branch !== ws.integration_branch) return invalidRequest(`branches_delivered names branch ${entry.branch}, not the integration branch`);
    seen.add(entry.repository);
  }
  return null;
}

export interface CompletionContext {
  kind: "STEP" | "MERGE";
  stepType: S["StepType"] | null;
  runWorkspaces: readonly S["Workspace"][];
  intent: S["Intent"] | null;
  stepId: string | null;
}

function mergeShapeError(body: S["Completion"]): ApiError | null {
  if (body.workspaces || body.nodes || body.stage_result || body.git) return invalidRequest("a MERGE attempt sends only outcome, failure and usage");
  if (!["DONE", "FAILED", "CANCELLED"].includes(body.outcome)) return invalidRequest("a MERGE attempt ends DONE, FAILED or CANCELLED");
  return null;
}

/** Order of protocol.md §8 for the workspace part: set rules (400) → already set (409) → equal to intent (400). */
function workspacesError(body: S["Completion"], ctx: CompletionContext): ApiError | null {
  const workspaces = body.workspaces;
  if (!workspaces) return null;
  if (ctx.stepType !== "synthesis") return invalidRequest("workspaces only on a synthesis");
  const rule = setRuleError(workspaces);
  if (rule) return rule;
  if (ctx.runWorkspaces.length > 0) return new ApiError(409, "WORKSPACE_ALREADY_SET", "the run has workspaces");
  if (!ctx.intent || ctx.intent.step_id !== ctx.stepId || !sameSet(workspaces, ctx.intent.workspaces))
    return invalidRequest("workspaces differ from the intent this step recorded");
  return null;
}

/** Every check `complete` runs before applying; the attempt stays RUNNING when one fails. */
export function completionError(body: S["Completion"], ctx: CompletionContext): ApiError | null {
  if (ctx.kind === "MERGE") return mergeShapeError(body);
  const workspacesProblem = workspacesError(body, ctx);
  if (workspacesProblem) return workspacesProblem;
  if (body.nodes) {
    const repositories = new Set([...ctx.runWorkspaces, ...(body.workspaces ?? [])].map((ws) => ws.repository));
    const nodes = nodeRuleError(body.nodes, repositories);
    if (nodes) return nodes;
  }
  const delivered = body.git?.branches_delivered;
  if (delivered) {
    if (ctx.stepType !== "synthesis") return invalidRequest("branches_delivered only on a synthesis");
    return deliveredRuleError(delivered, ctx.runWorkspaces);
  }
  return null;
}
