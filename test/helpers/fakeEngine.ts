// A small in-memory engine with the server rules the worker relies on (protocol.md, API 3.0): one step of the run
// at a time (NG3, nodes in creation order after their dependencies), plan nodes, stage transitions, retries,
// questions answered at once (autoAnswer), the worker's release (NG4) and the user's release of a held run.
import { ApiError } from "../../src/services/ginkgo-client/api.ts";
import type {
  Claim,
  ClaimInput,
  Completion,
  CompletionAck,
  Node,
  RunStatus,
  StepSource,
  StepStatus,
  StepType,
} from "../../src/services/ginkgo-client/decode.ts";

export interface StageDef {
  id: string;
  steps: { id: string; type: StepType; depends_on?: string[]; actions?: string[] }[];
}

interface EngineStep {
  key: string;
  stage: string;
  local: string;
  type: StepType;
  source: StepSource;
  instruction_step_id: string | null;
  depends_on: string[];
  actions: string[];
  content: string | null;
  status: StepStatus;
  result_md: string | null;
  attempts: { status: string; cause?: string; detail?: string }[];
}

interface OpenAttempt {
  id: string;
  step: string;
  inputs: ClaimInput[];
}

type StepFields = Pick<EngineStep, "type" | "source" | "instruction_step_id" | "depends_on" | "actions" | "content">;

const COMPLETION_KEYS = ["outcome", "failure", "nodes", "stage_result", "finish_run", "usage", "workflow_version", "result_md"];
const NODE_KEYS = ["id", "content", "depends_on", "actions"];

function invalidRequest(message: string): ApiError {
  return new ApiError(400, "INVALID_REQUEST", message);
}

/** API 3.0 shape rules the real server applies through its schema: no Git or workspace fields anywhere. */
export function completionError(body: Completion): ApiError | null {
  const extra = Object.keys(body).find((key) => !COMPLETION_KEYS.includes(key));
  if (extra) return invalidRequest(`unknown field ${extra}`);
  for (const node of body.nodes ?? []) {
    const unknown = Object.keys(node).find((key) => !NODE_KEYS.includes(key));
    if (unknown) return invalidRequest(`node ${node.id}: unknown field ${unknown}`);
  }
  return null;
}

export class FakeEngine {
  readonly runId = "0193f000-0000-7000-8000-000000000001";
  readonly taskId = "0193f000-0000-7000-8000-000000000002";
  status: RunStatus = "RUNNING";
  readonly steps: EngineStep[] = [];
  readonly stageResults = new Map<string, string>();
  readonly completions: { attempt: string; step: string; body: Completion }[] = [];
  readonly releases: { attempt: string; step: string; reason: string }[] = [];
  readonly attempts = new Map<string, OpenAttempt>();
  cancelRequested = false;
  autoAnswer = false;
  private stageIndex = 0;
  private attemptSeq = 0;

  readonly stages: StageDef[];
  readonly taskContent: string;
  readonly workflow: { slug: string; version: string; hash: string };
  readonly limits = { step_attempts: 2, max_plan_steps: 10, max_replans: 2, step_timeout_minutes: 5 };

  /** `done` plays stages that finished earlier (for example on another worker), with their stage results. */
  constructor(stages: StageDef[], taskContent: string, workflow: { slug: string; version: string; hash: string }, done: Record<string, string> = {}) {
    this.stages = stages;
    this.taskContent = taskContent;
    this.workflow = workflow;
    for (const [stage, result] of Object.entries(done)) this.stageResults.set(stage, result);
    if (stages.length > 0) this.openStage(this.stageResults.size);
  }

  private stage(): StageDef {
    const stage = this.stages[this.stageIndex];
    if (!stage) throw new Error("no current stage");
    return stage;
  }

  private find(key: string): EngineStep {
    const step = this.steps.find((s) => s.key === key);
    if (!step) throw new Error(`unknown step ${key}`);
    return step;
  }

  private addStep(stage: string, local: string, fields: StepFields): void {
    this.steps.push({ key: `${stage}.${local}`, stage, local, ...fields, status: "PENDING", result_md: null, attempts: [] });
  }

  private openStage(index: number): void {
    this.stageIndex = index;
    const stage = this.stage();
    for (const def of stage.steps)
      this.addStep(stage.id, def.id, {
        type: def.type,
        source: "DECLARED",
        instruction_step_id: def.id,
        depends_on: (def.depends_on ?? []).map((d) => `${stage.id}.${d}`),
        actions: def.actions ?? [],
        content: null,
      });
  }

  private finished(key: string): boolean {
    const status = this.find(key).status;
    return status === "DONE" || status === "NO_OP";
  }

  /** NG3: nothing while a step runs or waits; otherwise the first step, in creation order, whose dependencies are done. */
  private next(): EngineStep | null {
    const current = this.steps.filter((s) => s.stage === this.stage().id);
    if (current.some((s) => s.status === "RUNNING" || s.status === "WAITING_FOR_HITL")) return null;
    for (const step of current.filter((s) => s.status === "PENDING" || s.status === "READY")) {
      if (step.type !== "synthesis" && step.depends_on.every((d) => this.finished(d))) return step;
      if (step.type === "synthesis" && current.every((s) => s === step || this.finished(s.key))) return step;
    }
    return null;
  }

  private inputsFor(step: EngineStep): ClaimInput[] {
    const inputs: ClaimInput[] = [
      { name: "task.md", ref: "task" },
      // Every fake task depends on one finished task, so the loop tests carry the upstream input end to end.
      { name: "upstream.md", ref: "upstream" },
      { name: "transcript.md", ref: "transcript" },
    ];
    for (const [stage] of this.stageResults) inputs.push({ name: `stages/${stage}.md`, ref: `stages/${stage}` });
    const plan = this.steps.find((s) => s.stage === step.stage && s.type === "plan" && s.status === "DONE");
    if (plan && step.type !== "plan") inputs.push({ name: "plan.md", ref: "plan" });
    const deps =
      step.type === "synthesis"
        ? this.steps.filter((s) => s.stage === step.stage && s.key !== step.key && this.finished(s.key)).map((s) => s.key)
        : step.depends_on;
    for (const d of deps) inputs.push({ name: `deps/${d}.md`, ref: `deps/${d}` });
    inputs.push({ name: "attempts.md", ref: "attempts" });
    return inputs;
  }

  claim(): Claim | null {
    if (this.status !== "RUNNING") return null;
    const step = this.next();
    if (!step) return null;
    const id = `0193f000-0000-7000-8000-${String(++this.attemptSeq).padStart(12, "0")}`;
    step.status = "RUNNING";
    const inputs = this.inputsFor(step);
    this.attempts.set(id, { id, step: step.key, inputs });
    return {
      attempt_id: id,
      lease_expires_at: new Date(Date.now() + 300_000).toISOString(),
      run: {
        run_id: this.runId,
        task_id: this.taskId,
        workflow_slug: this.workflow.slug,
        workflow_version: this.workflow.version,
        workflow_hash: this.workflow.hash,
      },
      step: {
        step_id: step.key,
        stage_id: step.stage,
        stage_index: this.stageIndex,
        stage_count: this.stages.length,
        local_id: step.local,
        type: step.type,
        source: step.source,
        instruction_step_id: step.instruction_step_id,
        depends_on: step.depends_on,
        actions: step.actions,
        content: step.content,
      },
      limits: { max_plan_steps: this.limits.max_plan_steps, replans_left: this.limits.max_replans, step_timeout_minutes: this.limits.step_timeout_minutes },
      inputs,
    };
  }

  input(attemptId: string, ref: string): string | null {
    const attempt = this.attempts.get(attemptId);
    if (!attempt || !attempt.inputs.some((i) => i.ref === ref)) return null;
    if (ref === "task") return this.taskContent;
    if (ref === "upstream") return "# Upstream tasks\n\n## Task `t-0` — Parent\n\nRun `r-0` (DONE)\n\nPR #1 open.\n";
    if (ref === "transcript") return "# Transcript\n\n_None._\n";
    if (ref.startsWith("stages/")) return this.stageResults.get(ref.slice("stages/".length)) ?? "";
    const step = this.find(attempt.step);
    if (ref === "plan") return this.steps.find((s) => s.stage === step.stage && s.type === "plan")?.result_md ?? "";
    if (ref.startsWith("deps/")) return this.find(ref.slice("deps/".length)).result_md ?? "";
    if (ref === "attempts") {
      if (step.attempts.length === 0) return "# Earlier attempts\n\n_None._\n";
      return `# Earlier attempts\n\n${step.attempts.map((a, i) => `- Attempt ${i + 1} — ${a.status}${a.cause ? ` (${a.cause})` : ""}: ${a.detail ?? "-"}`).join("\n")}\n`;
    }
    return null;
  }

  /** NG10: the run's status, as POST /run-statuses reports it for the runs this worker had attempts in. */
  runStatuses(runIds: readonly string[]): { run_id: string; status: RunStatus; finished_at: string | null }[] {
    if (!runIds.includes(this.runId) || this.attemptSeq === 0) return [];
    const finished = this.status === "DONE" || this.status === "FAILED" || this.status === "CANCELLED";
    return [{ run_id: this.runId, status: this.status, finished_at: finished ? new Date().toISOString() : null }];
  }

  /** NG4, worker side: the attempt is cancelled without counting and the step can run again (on any worker). */
  release(attemptId: string, reason: string): CompletionAck {
    const attempt = this.attempts.get(attemptId);
    if (!attempt) throw new ApiError(409, "LEASE_LOST", "lease lost");
    if (reason.length < 1 || reason.length > 2_000) throw invalidRequest("reason must have 1 to 2000 characters");
    this.attempts.delete(attemptId);
    this.releases.push({ attempt: attemptId, step: attempt.step, reason });
    const step = this.find(attempt.step);
    // protocol.md §10: a released attempt renders as `- Attempt <i> — CANCELLED (released by worker): <reason>`.
    step.attempts.push({ status: "CANCELLED", cause: "released by worker", detail: reason });
    step.status = "READY";
    return { attempt_id: attemptId, status: "CANCELLED", step_status: step.status, run_status: this.status, question_number: null };
  }

  /** NG4, user side: POST /runs/{id}/release closes the running attempt; the worker learns it from a 409. */
  releaseByUser(): void {
    for (const attempt of this.attempts.values()) this.find(attempt.step).status = "READY";
    this.attempts.clear();
  }

  /** Rejected completions (400/409): the attempt stays RUNNING, as on the server. */
  readonly rejected: { attempt: string; body: Completion; error: string }[] = [];

  complete(attemptId: string, body: Completion): CompletionAck | "LEASE_LOST" {
    const attempt = this.attempts.get(attemptId);
    if (!attempt) return "LEASE_LOST";
    const step = this.find(attempt.step);
    const error = completionError(body);
    if (error) {
      this.rejected.push({ attempt: attemptId, body, error: error.message });
      throw error;
    }
    this.attempts.delete(attemptId);
    this.completions.push({ attempt: attemptId, step: attempt.step, body });
    this.applyStep(step, body);
    return { attempt_id: attemptId, status: body.outcome, step_status: step.status, run_status: this.status, question_number: null };
  }

  private applyStep(step: EngineStep, body: Completion): void {
    step.attempts.push({ status: body.outcome, ...(body.failure ? { cause: body.failure.cause, detail: body.failure.detail } : {}) });
    if (body.failure?.cause === "BLOCKED") {
      // NG11: the agent's own conclusion is final: no retry, the run fails at once.
      step.status = "FAILED";
      this.status = "FAILED";
      return;
    }
    if (body.outcome === "FAILED" || body.outcome === "CANCELLED") {
      const failed = step.attempts.filter((a) => a.status === "FAILED").length;
      step.status = failed >= this.limits.step_attempts ? "FAILED" : "READY";
      if (step.status === "FAILED") this.status = "FAILED";
      return;
    }
    if (body.outcome === "NEEDS_HUMAN") {
      // autoAnswer plays a user who answers at once: the step runs again (O6).
      step.status = this.autoAnswer ? "READY" : "WAITING_FOR_HITL";
      return;
    }
    step.status = body.outcome;
    step.result_md = body.result_md;
    for (const node of body.nodes ?? []) this.addNode(step, node);
    if (step.type === "synthesis" && (body.stage_result || body.outcome === "NO_OP")) {
      this.stageResults.set(step.stage, body.result_md);
      // finish_run: the run ends here; later stages never open.
      if (body.finish_run === true) this.status = "DONE";
      else if (this.stageIndex + 1 < this.stages.length) this.openStage(this.stageIndex + 1);
      else this.status = "DONE";
    }
  }

  private addNode(step: EngineStep, node: Node): void {
    this.addStep(step.stage, node.id, {
      type: "task",
      source: step.type === "plan" ? "PLAN" : "REPLAN",
      instruction_step_id: null,
      depends_on: node.depends_on.map((d) => `${step.stage}.${d}`),
      actions: node.actions,
      content: node.content,
    });
  }
}
