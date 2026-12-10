// The agent output protocol (A2, prompts/output.md): the agent writes result.md and ends it with one fenced
// ```json block holding the structured decision. This module splits and decodes it; graph.ts and decide.ts
// check it against the step.
import { asArray, asBool, asOneOf, asRecord, asString, COMMIT_SHA, DecodeError, isRecord, onlyKeys } from "../lib/decode.ts";

export const AGENT_OUTCOMES = ["DONE", "NO_OP", "NEEDS_HUMAN", "FAILED"] as const;
export type AgentOutcome = (typeof AGENT_OUTCOMES)[number];

export interface PlanNode {
  id: string;
  content: string;
  depends_on: string[];
  writes_code: boolean;
  actions: string[];
}

export interface WorkspaceRequest {
  repository: string;
  base_branch: string;
  integration_branch: string;
  base_commit?: string;
}

export interface AgentDecision {
  outcome: AgentOutcome;
  nodes?: PlanNode[];
  stage_result?: "PASS" | "NO_OP";
  workspace?: WorkspaceRequest;
}

export interface ParsedResult {
  /** result.md without the trailing JSON block: what the server stores and later steps read. */
  markdown: string;
  decision: AgentDecision;
}

/** result.md could not be used; `reason` goes to attempts.md so the next attempt can fix it. */
export class InvalidResult extends Error {
  readonly reason: string;

  constructor(reason: string, options?: { cause?: unknown }) {
    super(reason, options);
    this.name = "InvalidResult";
    this.reason = reason;
  }
}

/** The decision block, matched from its opening fence to the end of the file. */
const TRAILING_JSON = /^```json[ \t]*\r?\n([\s\S]*?)\r?\n```[ \t]*\s*$/;
/** Opening `json` fences at the start of a line (a fence inside a JSON string is never at a line start). */
const JSON_FENCE = /(?:^|\n)(```json[ \t]*\r?\n)/g;
const NODE_KEYS = ["id", "content", "depends_on", "writes_code", "actions"] as const;
const DECISION_KEYS = ["outcome", "nodes", "stage_result", "workspace"] as const;
const WORKSPACE_KEYS = ["repository", "base_branch", "integration_branch", "base_commit"] as const;
export const NODE_ID = /^[a-z][a-z0-9-]{0,47}$/;
const ACTION_ID = /^[a-z][a-z0-9-]{0,47}$/;
const LOCAL_REF = /^[a-z][a-z0-9.-]{0,127}$/;
export const MAX_NODE_CONTENT = 262_144;

function decodeNode(value: unknown, path: string): PlanNode {
  const r = asRecord(value, path);
  onlyKeys(r, path, NODE_KEYS);
  return {
    id: asString(r.id, `${path}.id`, { pattern: NODE_ID }),
    content: asString(r.content, `${path}.content`, { min: 1, max: MAX_NODE_CONTENT }),
    depends_on:
      r.depends_on === undefined
        ? []
        : asArray(r.depends_on, `${path}.depends_on`).map((d, i) => asString(d, `${path}.depends_on[${i}]`, { pattern: LOCAL_REF })),
    writes_code: r.writes_code === undefined ? false : asBool(r.writes_code, `${path}.writes_code`),
    actions: r.actions === undefined ? [] : asArray(r.actions, `${path}.actions`).map((a, i) => asString(a, `${path}.actions[${i}]`, { pattern: ACTION_ID })),
  };
}

function decodeWorkspaceRequest(value: unknown): WorkspaceRequest {
  const r = asRecord(value, "workspace");
  onlyKeys(r, "workspace", WORKSPACE_KEYS);
  const request: WorkspaceRequest = {
    repository: asString(r.repository, "workspace.repository", { min: 1, max: 1024 }),
    base_branch: asString(r.base_branch, "workspace.base_branch", { min: 1, max: 255 }),
    integration_branch: asString(r.integration_branch, "workspace.integration_branch", { min: 1, max: 255 }),
  };
  if (r.base_commit !== undefined && r.base_commit !== null) request.base_commit = asString(r.base_commit, "workspace.base_commit", { pattern: COMMIT_SHA });
  return request;
}

export function decodeDecision(value: unknown): AgentDecision {
  const r = asRecord(value, "result");
  onlyKeys(r, "result", DECISION_KEYS);
  const decision: AgentDecision = { outcome: asOneOf(r.outcome, "result.outcome", AGENT_OUTCOMES) };
  if (r.nodes !== undefined && r.nodes !== null) decision.nodes = asArray(r.nodes, "result.nodes").map((n, i) => decodeNode(n, `result.nodes[${i}]`));
  if (r.stage_result !== undefined && r.stage_result !== null)
    decision.stage_result = asOneOf(r.stage_result, "result.stage_result", ["PASS", "NO_OP"] as const);
  if (r.workspace !== undefined && r.workspace !== null) decision.workspace = decodeWorkspaceRequest(r.workspace);
  return decision;
}

/** The last line-start ```json block when it closes the file; earlier ```json blocks (evidence) are Markdown. */
function trailingJsonBlock(text: string): { index: number; body: string } | null {
  let start = -1;
  for (const fence of text.matchAll(JSON_FENCE)) start = fence.index + fence[0].length - (fence[1]?.length ?? 0);
  if (start === -1) return null;
  const body = TRAILING_JSON.exec(text.slice(start))?.[1];
  return body === undefined ? null : { index: start, body };
}

/** Split result.md into its Markdown and the decoded trailing JSON decision. */
export function parseResultMarkdown(text: string): ParsedResult {
  const match = trailingJsonBlock(text);
  if (!match) throw new InvalidResult("result.md does not end with a fenced ```json block holding the decision");
  let value: unknown;
  try {
    value = JSON.parse(match.body);
  } catch (error) {
    throw new InvalidResult(`the JSON block at the end of result.md is not valid JSON: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    });
  }
  if (!isRecord(value)) throw new InvalidResult("the JSON block at the end of result.md is not a JSON object");
  try {
    const decision = decodeDecision(value);
    return { markdown: text.slice(0, match.index).trimEnd() + "\n", decision };
  } catch (error) {
    if (error instanceof DecodeError) throw new InvalidResult(`the decision JSON is invalid: ${error.message}`, { cause: error });
    throw error;
  }
}
