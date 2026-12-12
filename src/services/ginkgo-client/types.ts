// The worker-facing shapes of the ginkgo-server contract (API 3.0: NG1-NG14, no Git, no MERGE work, no workspaces),
// as named aliases of the generated contract types, so the rest of the worker never reaches into `generated/`.
import type { components, operations } from "./generated/openapi.ts";

type S = components["schemas"];

export type Meta = S["Meta"];
export type Usage = S["Usage"];
export type WorkerMode = S["WorkerMode"];
export type AttemptStatus = S["AttemptStatus"];
export type StepStatus = S["StepStatus"];
export type RunStatus = S["RunStatus"];
export type StepType = S["StepType"];
export type StepSource = S["StepSource"];
export type Outcome = S["Outcome"];
/** NG11: BLOCKED is the agent's own conclusion that the step cannot be done; the server does not retry it. */
export type FailureCause = S["FailureCause"];
export type ErrorBody = S["ErrorBody"];
export type ErrorCode = ErrorBody["code"];
export type ClaimRun = S["ClaimRun"];
export type ClaimStep = S["ClaimStep"];
export type ClaimLimits = S["ClaimLimits"];
export type ClaimInput = S["ClaimInput"];
/** One STEP attempt; API 3.0 has no other kind of work. */
export type Claim = S["Claim"];
export type Node = S["Node"];
/**
 * The contract's Completion. openapi-typescript marks a property with a `default` as required, but in a request body
 * a defaulted property may be left out: the worker omits `finish_run` unless it is true.
 */
export type Completion = Omit<S["Completion"], "finish_run"> & Partial<Pick<S["Completion"], "finish_run">>;
export type CompletionAck = S["CompletionAck"];
/** NG4: the worker cannot do the run and returns it to the pool. */
export type ReleaseRequest = operations["releaseAttempt"]["requestBody"]["content"]["application/json"];

export type Heartbeat = operations["heartbeat"]["responses"][200]["content"]["application/json"];

/** NG10: POST /run-statuses, for the runs whose folders this worker keeps (1 to 200 ids). */
export type RunStatusesRequest = operations["getRunStatuses"]["requestBody"]["content"]["application/json"];
export type RunStatusEntry = S["RunStatusEntry"];
/** Only runs this worker had attempts in, ordered by run id; unknown or foreign ids are omitted. */
export type RunStatuses = operations["getRunStatuses"]["responses"][200]["content"]["application/json"];
