// Response decoders for the worker operations of contracts/server-openapi.yaml (API 3.0). Each returns the
// generated contract type (`types.ts`), so a contract change that the decoder does not follow fails the type check.
import { asArray, asBool, asInt, asNullableString, asOneOf, asRecord, asString, asStringArray, isRecord } from "../../lib/decode.ts";
import type { Claim, ClaimRun, ClaimStep, CompletionAck, ErrorBody, ErrorCode, Heartbeat, Meta, RunStatuses } from "./types.ts";

export type * from "./types.ts";

const STEP_TYPES = ["plan", "task", "synthesis"] as const;
const STEP_SOURCES = ["DECLARED", "PLAN", "REPLAN"] as const;
const ATTEMPT_STATUSES = ["RUNNING", "DONE", "NO_OP", "NEEDS_HUMAN", "FAILED", "CANCELLED", "LEASE_LOST"] as const;
const STEP_STATUSES = ["PENDING", "READY", "RUNNING", "WAITING_FOR_HITL", "DONE", "NO_OP", "FAILED", "CANCELLED"] as const;
const RUN_STATUSES = ["RUNNING", "WAITING_FOR_HITL", "CANCELLING", "DONE", "FAILED", "CANCELLED"] as const;
const ERROR_CODES: readonly ErrorCode[] = [
  "INVALID_REQUEST",
  "WORKFLOW_UNKNOWN",
  "UNAUTHORIZED",
  "NOT_FOUND",
  "INVALID_STATE",
  "LEASE_LOST",
  "ATTEMPT_CLOSED",
  "VERSION_CONFLICT",
  "IDEMPOTENCY_CONFLICT",
  "QUESTION_NOT_OPEN",
  "PAYLOAD_TOO_LARGE",
  "WORKFLOWS_UNAVAILABLE",
  "SCHEMA_MISMATCH",
  "INTERNAL",
];

const SLUG = /^[a-z][a-z0-9-]{0,31}$/;
const VERSION = /^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const HASH = /^sha256:[0-9a-f]{64}$/;
const STEP_KEY = /^[a-z][a-z0-9-]{0,31}\.[a-z][a-z0-9.-]{0,127}$/;
const ACTION_ID = /^[a-z][a-z0-9-]{0,47}$/;
/** Run ids name the run folder (`data/runs/<run_id>/`), so they must be safe as one path segment. */
const RUN_ID = /^[0-9a-fA-F-]{36}$/;
const INPUT_REF = /^(task|upstream|transcript|attempts|plan|stages\/[a-z][a-z0-9-]{0,31}|deps\/[a-z][a-z0-9-]{0,31}\.[a-z][a-z0-9.-]{0,127})$/;

export function decodeMeta(value: unknown): Meta {
  const r = asRecord(value, "meta");
  const url = asString(r.workflows_url, "meta.workflows_url", { pattern: /^https?:\/\/\S+$/ });
  return {
    api_version: asString(r.api_version, "meta.api_version", { pattern: /^[0-9]+\.[0-9]+$/ }),
    server_commit: asString(r.server_commit, "meta.server_commit"),
    workflows_url: url.replace(/\/+$/, ""),
  };
}

function decodeClaimRun(value: unknown): ClaimRun {
  const r = asRecord(value, "claim.run");
  return {
    run_id: asString(r.run_id, "claim.run.run_id", { pattern: RUN_ID }),
    task_id: asString(r.task_id, "claim.run.task_id", { min: 1 }),
    workflow_slug: asString(r.workflow_slug, "claim.run.workflow_slug", { pattern: SLUG }),
    workflow_version: asString(r.workflow_version, "claim.run.workflow_version", { pattern: VERSION }),
    workflow_hash: asString(r.workflow_hash, "claim.run.workflow_hash", { pattern: HASH }),
    // API 3.5: the run this run resumed; its folder, when this worker still has it, becomes this run's folder.
    resumed_from_run_id:
      r.resumed_from_run_id === undefined || r.resumed_from_run_id === null
        ? null
        : asString(r.resumed_from_run_id, "claim.run.resumed_from_run_id", { min: 1 }),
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
    actions: asStringArray(r.actions, "claim.step.actions", { pattern: ACTION_ID }),
    content: asNullableString(r.content, "claim.step.content"),
  };
}

export function decodeClaim(value: unknown): Claim {
  const r = asRecord(value, "claim");
  const limits = asRecord(r.limits, "claim.limits");
  return {
    attempt_id: asString(r.attempt_id, "claim.attempt_id", { pattern: /^[0-9a-fA-F-]{36}$/ }),
    lease_expires_at: asString(r.lease_expires_at, "claim.lease_expires_at"),
    run: decodeClaimRun(r.run),
    step: decodeClaimStep(r.step),
    limits: {
      max_plan_steps: asInt(limits.max_plan_steps, "claim.limits.max_plan_steps", { min: 0 }),
      replans_left: asInt(limits.replans_left, "claim.limits.replans_left", { min: 0 }),
      step_timeout_minutes: asInt(limits.step_timeout_minutes, "claim.limits.step_timeout_minutes", { min: 1 }),
    },
    inputs: asArray(r.inputs, "claim.inputs").map((input, i) => {
      const x = asRecord(input, `claim.inputs[${i}]`);
      return { name: asString(x.name, `claim.inputs[${i}].name`, { min: 1 }), ref: asString(x.ref, `claim.inputs[${i}].ref`, { pattern: INPUT_REF }) };
    }),
  };
}

export function decodeHeartbeat(value: unknown): Heartbeat {
  const r = asRecord(value, "heartbeat");
  return {
    lease_expires_at: asString(r.lease_expires_at, "heartbeat.lease_expires_at"),
    cancel_requested: asBool(r.cancel_requested, "heartbeat.cancel_requested"),
  };
}

export function decodeAck(value: unknown): CompletionAck {
  const r = asRecord(value, "ack");
  const q = r.question_number;
  return {
    attempt_id: asString(r.attempt_id, "ack.attempt_id"),
    status: asOneOf(r.status, "ack.status", ATTEMPT_STATUSES),
    step_status: asOneOf(r.step_status, "ack.step_status", STEP_STATUSES),
    run_status: asOneOf(r.run_status, "ack.run_status", RUN_STATUSES),
    question_number: q === undefined || q === null ? null : asInt(q, "ack.question_number", { min: 1 }),
  };
}

/** NG10: the statuses of runs this worker had attempts in; entries with an unknown shape are an error. */
export function decodeRunStatuses(value: unknown): RunStatuses {
  const r = asRecord(value, "run_statuses");
  return {
    runs: asArray(r.runs, "run_statuses.runs").map((entry, i) => {
      const x = asRecord(entry, `run_statuses.runs[${i}]`);
      return {
        run_id: asString(x.run_id, `run_statuses.runs[${i}].run_id`, { pattern: RUN_ID }),
        status: asOneOf(x.status, `run_statuses.runs[${i}].status`, RUN_STATUSES),
        finished_at: asNullableString(x.finished_at, `run_statuses.runs[${i}].finished_at`),
      };
    }),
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
