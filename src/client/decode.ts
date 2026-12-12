// Response decoders for the worker operations of contracts/server-openapi.yaml. Each returns the generated
// contract type, so a contract change that the decoder does not follow fails the type check.
import { asArray, asBool, asInt, asNullableString, asOneOf, asRecord, asString, asStringArray, COMMIT_SHA, DecodeError, isRecord } from "../lib/decode.ts";
import type { components } from "./generated/openapi.ts";

type S = components["schemas"];
export type Claim = S["Claim"];
export type ClaimRun = S["ClaimRun"];
export type ClaimStep = S["ClaimStep"];
export type MergeState = S["MergeState"];
export type MergeRepository = S["MergeRepository"];
export type PendingStep = S["PendingStep"];
export type Workspace = S["Workspace"];
export type RunWorkspace = S["RunWorkspace"];
export type Intent = S["Intent"];
export type Completion = S["Completion"];
export type BranchDelivered = S["BranchDelivered"];
export type CompletionAck = S["CompletionAck"];
export type Meta = S["Meta"];
export type Node = S["Node"];
export type Usage = S["Usage"];
export type FailureCause = S["FailureCause"];
export type Outcome = S["Outcome"];
export type WorkerMode = S["WorkerMode"];
export type ErrorBody = S["ErrorBody"];
export interface Heartbeat {
  lease_expires_at: string;
  cancel_requested: boolean;
}
export interface ConflictResult {
  resolve_step_id: string;
  merge: MergeState;
}

const STEP_TYPES = ["plan", "task", "synthesis", "resolve"] as const;
const STEP_SOURCES = ["DECLARED", "PLAN", "REPLAN", "RESOLVE"] as const;
const ATTEMPT_STATUSES = ["RUNNING", "DONE", "NO_OP", "NEEDS_HUMAN", "FAILED", "CANCELLED", "LEASE_LOST"] as const;
const STEP_STATUSES = ["PENDING", "READY", "RUNNING", "WAITING_FOR_HITL", "DONE", "NO_OP", "FAILED", "CANCELLED"] as const;
const RUN_STATUSES = ["RUNNING", "WAITING_FOR_HITL", "CANCELLING", "DONE", "FAILED", "CANCELLED"] as const;
const ERROR_CODES = [
  "INVALID_REQUEST",
  "WORKFLOW_UNKNOWN",
  "UNAUTHORIZED",
  "NOT_FOUND",
  "INVALID_STATE",
  "LEASE_LOST",
  "ATTEMPT_CLOSED",
  "VERSION_CONFLICT",
  "IDEMPOTENCY_CONFLICT",
  "INTEGRATION_HEAD_MISMATCH",
  "WORKSPACE_ALREADY_SET",
  "QUESTION_NOT_OPEN",
  "PAYLOAD_TOO_LARGE",
  "WORKFLOWS_UNAVAILABLE",
  "SCHEMA_MISMATCH",
  "INTERNAL",
] as const;

const SLUG = /^[a-z][a-z0-9-]{0,31}$/;
const VERSION = /^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const HASH = /^sha256:[0-9a-f]{64}$/;
const STEP_KEY = /^[a-z][a-z0-9-]{0,31}\.[a-z][a-z0-9.-]{0,127}$/;
const ACTION_ID = /^[a-z][a-z0-9-]{0,47}$/;
/** Step branches are always `ginkgo/<run_id>/<step_id>`; the worker never acts on another branch from the server. */
const ENGINE_BRANCH = /^ginkgo\/[0-9A-Za-z-]+\/[a-z][a-z0-9-]{0,31}\.[a-z][a-z0-9.-]{0,127}$/;
const INPUT_REF = /^(task|transcript|attempts|plan|stages\/[a-z][a-z0-9-]{0,31}|deps\/[a-z][a-z0-9-]{0,31}\.[a-z][a-z0-9.-]{0,127})$/;

const sha = (v: unknown, p: string): string => asString(v, p, { pattern: COMMIT_SHA });
const nullable = <T>(v: unknown, decode: (x: unknown) => T): T | null => (v === null || v === undefined ? null : decode(v));

export function decodeMeta(value: unknown): Meta {
  const r = asRecord(value, "meta");
  const url = asString(r.workflows_url, "meta.workflows_url", { pattern: /^https?:\/\/\S+$/ });
  return {
    api_version: asString(r.api_version, "meta.api_version", { pattern: /^[0-9]+\.[0-9]+$/ }),
    server_commit: asString(r.server_commit, "meta.server_commit"),
    workflows_url: url.replace(/\/+$/, ""),
  };
}

export function decodeWorkspace(value: unknown, path: string): Workspace {
  const r = asRecord(value, path);
  return {
    repository: asString(r.repository, `${path}.repository`, { min: 1, max: 1024 }),
    base_branch: asString(r.base_branch, `${path}.base_branch`, { min: 1, max: 255 }),
    base_commit: sha(r.base_commit, `${path}.base_commit`),
    integration_branch: asString(r.integration_branch, `${path}.integration_branch`, { min: 1, max: 255 }),
  };
}

function decodeRunWorkspace(value: unknown, path: string): RunWorkspace {
  const r = asRecord(value, path);
  return { ...decodeWorkspace(r, path), integration_head: sha(r.integration_head, `${path}.integration_head`) };
}

export function decodeIntent(value: unknown, path = "intent"): Intent {
  const r = asRecord(value, path);
  const workspaces = asArray(r.workspaces, `${path}.workspaces`).map((w, i) => decodeWorkspace(w, `${path}.workspaces[${i}]`));
  if (workspaces.length === 0) throw new DecodeError(`${path}.workspaces`, "must not be empty");
  return {
    step_id: asString(r.step_id, `${path}.step_id`, { pattern: STEP_KEY }),
    recorded_at: asString(r.recorded_at, `${path}.recorded_at`),
    workspaces,
  };
}

function decodePendingStep(value: unknown, path: string): PendingStep {
  const r = asRecord(value, path);
  return {
    step_id: asString(r.step_id, `${path}.step_id`, { pattern: STEP_KEY }),
    branch: asString(r.branch, `${path}.branch`, { pattern: ENGINE_BRANCH }),
    head_commit: sha(r.head_commit, `${path}.head_commit`),
  };
}

function decodeMergeRepository(value: unknown, path: string): MergeRepository {
  const r = asRecord(value, path);
  const pm = r.pending_merge;
  return {
    repository: asString(r.repository, `${path}.repository`, { min: 1, max: 1024 }),
    integration_branch: asString(r.integration_branch, `${path}.integration_branch`, { min: 1, max: 255 }),
    integration_head: sha(r.integration_head, `${path}.integration_head`),
    pending_merge: nullable(pm, (v) => {
      const m = asRecord(v, `${path}.pending_merge`);
      return {
        step_id: asString(m.step_id, `${path}.pending_merge.step_id`, { pattern: STEP_KEY }),
        head: sha(m.head, `${path}.pending_merge.head`),
        base: sha(m.base, `${path}.pending_merge.base`),
      };
    }),
    pending: asArray(r.pending, `${path}.pending`).map((p, i) => decodePendingStep(p, `${path}.pending[${i}]`)),
  };
}

/** The run's merge state, one entry per repository in `workspaces` order (MR5). */
export function decodeMergeState(value: unknown, path = "merge"): MergeState {
  const r = asRecord(value, path);
  const repositories = asArray(r.repositories, `${path}.repositories`).map((x, i) => decodeMergeRepository(x, `${path}.repositories[${i}]`));
  if (repositories.length === 0) throw new DecodeError(`${path}.repositories`, "must not be empty");
  return { repositories };
}

function decodeClaimRun(value: unknown): ClaimRun {
  const r = asRecord(value, "claim.run");
  return {
    run_id: asString(r.run_id, "claim.run.run_id", { min: 1 }),
    task_id: asString(r.task_id, "claim.run.task_id", { min: 1 }),
    workflow_slug: asString(r.workflow_slug, "claim.run.workflow_slug", { pattern: SLUG }),
    workflow_version: asString(r.workflow_version, "claim.run.workflow_version", { pattern: VERSION }),
    workflow_hash: asString(r.workflow_hash, "claim.run.workflow_hash", { pattern: HASH }),
    workspaces: asArray(r.workspaces, "claim.run.workspaces").map((w, i) => decodeRunWorkspace(w, `claim.run.workspaces[${i}]`)),
    intent: nullable(r.intent, (v) => decodeIntent(v, "claim.run.intent")),
  };
}

function decodeClaimStep(value: unknown): ClaimStep {
  const r = asRecord(value, "claim.step");
  return {
    step_id: asString(r.step_id, "claim.step.step_id", { pattern: STEP_KEY }),
    stage_id: asString(r.stage_id, "claim.step.stage_id", { pattern: SLUG }),
    stage_index: asInt(r.stage_index, "claim.step.stage_index", { min: 0 }),
    stage_count: asInt(r.stage_count, "claim.step.stage_count", { min: 1 }),
    local_id: asString(r.local_id, "claim.step.local_id", { min: 1 }),
    type: asOneOf(r.type, "claim.step.type", STEP_TYPES),
    source: asOneOf(r.source, "claim.step.source", STEP_SOURCES),
    instruction_step_id: asNullableString(r.instruction_step_id, "claim.step.instruction_step_id"),
    depends_on: asStringArray(r.depends_on, "claim.step.depends_on", { pattern: STEP_KEY }),
    writes_code: asBool(r.writes_code, "claim.step.writes_code"),
    repository: nullable(r.repository, (v) => asString(v, "claim.step.repository", { min: 1, max: 1024 })),
    actions: asStringArray(r.actions, "claim.step.actions", { pattern: ACTION_ID }),
    content: asNullableString(r.content, "claim.step.content"),
    start_commit: nullable(r.start_commit, (v) => sha(v, "claim.step.start_commit")),
    resolves: nullable(r.resolves, (v) => decodePendingStep(v, "claim.step.resolves")),
  };
}

export function decodeClaim(value: unknown): Claim {
  const r = asRecord(value, "claim");
  const kind = asOneOf(r.kind, "claim.kind", ["STEP", "MERGE"] as const);
  const limits = asRecord(r.limits, "claim.limits");
  const claim: Claim = {
    attempt_id: asString(r.attempt_id, "claim.attempt_id", { pattern: /^[0-9a-fA-F-]{36}$/ }),
    kind,
    lease_expires_at: asString(r.lease_expires_at, "claim.lease_expires_at"),
    run: decodeClaimRun(r.run),
    step: nullable(r.step, decodeClaimStep),
    limits: {
      max_plan_steps: asInt(limits.max_plan_steps, "claim.limits.max_plan_steps", { min: 0 }),
      replans_left: asInt(limits.replans_left, "claim.limits.replans_left", { min: 0 }),
      step_timeout_minutes: asInt(limits.step_timeout_minutes, "claim.limits.step_timeout_minutes", { min: 1 }),
    },
    inputs: asArray(r.inputs, "claim.inputs").map((input, i) => {
      const x = asRecord(input, `claim.inputs[${i}]`);
      return { name: asString(x.name, `claim.inputs[${i}].name`, { min: 1 }), ref: asString(x.ref, `claim.inputs[${i}].ref`, { pattern: INPUT_REF }) };
    }),
    merge: nullable(r.merge, (v) => decodeMergeState(v)),
  };
  if (kind === "STEP" && claim.step === null) throw new DecodeError("claim.step", "is required for a STEP claim");
  if (kind === "MERGE" && claim.merge === null) throw new DecodeError("claim.merge", "is required for a MERGE claim");
  return claim;
}

export function decodeHeartbeat(value: unknown): Heartbeat {
  const r = asRecord(value, "heartbeat");
  return {
    lease_expires_at: asString(r.lease_expires_at, "heartbeat.lease_expires_at"),
    cancel_requested: asBool(r.cancel_requested, "heartbeat.cancel_requested"),
  };
}

export function decodeConflict(value: unknown): ConflictResult {
  const r = asRecord(value, "conflict");
  return {
    resolve_step_id: asString(r.resolve_step_id, "conflict.resolve_step_id", { pattern: STEP_KEY }),
    merge: decodeMergeState(r.merge, "conflict.merge"),
  };
}

export function decodeAck(value: unknown): CompletionAck {
  const r = asRecord(value, "ack");
  const q = r.question_number;
  return {
    attempt_id: asString(r.attempt_id, "ack.attempt_id"),
    status: asOneOf(r.status, "ack.status", ATTEMPT_STATUSES),
    step_status: nullable(r.step_status, (v) => asOneOf(v, "ack.step_status", STEP_STATUSES)),
    run_status: asOneOf(r.run_status, "ack.run_status", RUN_STATUSES),
    question_number: q === undefined || q === null ? null : asInt(q, "ack.question_number", { min: 1 }),
  };
}

/** The `error` body of a failed response, or null when the body is not a contract error. */
export function decodeErrorBody(value: unknown): ErrorBody | null {
  if (!isRecord(value) || !isRecord(value.error)) return null;
  const e = value.error;
  const code = ERROR_CODES.find((c) => c === e.code);
  if (code === undefined || typeof e.message !== "string") return null;
  return { code, message: e.message, ...(isRecord(e.details) ? { details: e.details } : {}) };
}
