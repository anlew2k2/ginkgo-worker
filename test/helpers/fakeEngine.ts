// A small in-memory engine with the server rules the worker relies on (protocol.md §6-§10, API 2.0), typed by the
// generated contract. Enough for one run of the sample workflow: readiness, plan nodes with repositories, stage
// transitions, the workspace set and its intent, merge marking per repository, MERGE jobs, conflicts with RESOLVE
// steps, retries and branch delivery per repository.
import { ApiError } from "../../src/client/api.ts";
import type { components } from "../../src/client/generated/openapi.ts";
import { FakeMergeServer } from "./fakeMergeServer.ts";
import { completionError, sameSet, setRuleError } from "./fakeRules.ts";

type S = components["schemas"];

export interface StageDef {
  id: string;
  steps: { id: string; type: "plan" | "task" | "synthesis"; depends_on?: string[]; writes_code?: boolean; actions?: string[] }[];
}

interface EngineStep {
  key: string;
  stage: string;
  local: string;
  type: S["StepType"];
  source: S["StepSource"];
  instruction_step_id: string | null;
  depends_on: string[];
  writes_code: boolean;
  repository: string | null;
  actions: string[];
  content: string | null;
  status: S["StepStatus"];
  start_commit: string | null;
  resolves: S["PendingStep"] | null;
  result_md: string | null;
  attempts: { status: string; cause?: string; detail?: string }[];
}

interface OpenAttempt {
  id: string;
  kind: "STEP" | "MERGE";
  step: string | null;
  inputs: S["ClaimInput"][];
}

export class FakeEngine {
  readonly runId = "0193f000-0000-7000-8000-000000000001";
  readonly taskId = "0193f000-0000-7000-8000-000000000002";
  status: S["RunStatus"] = "RUNNING";
  reason: S["ReasonCode"] | null = null;
  workspaces: S["Workspace"][] = [];
  intent: S["Intent"] | null = null;
  merge: FakeMergeServer | null = null;
  delivered: S["BranchDelivered"][] = [];
  readonly steps: EngineStep[] = [];
  readonly stageResults = new Map<string, string>();
  readonly completions: { attempt: string; step: string | null; body: S["Completion"] }[] = [];
  readonly attempts = new Map<string, OpenAttempt>();
  cancelRequested = false;
  autoAnswer = false;
  private stageIndex = 0;
  private attemptSeq = 0;
  private mergeRunning = false;

  readonly stages: StageDef[];
  readonly taskContent: string;
  readonly workflow: { slug: string; version: string; hash: string };
  readonly limits = { step_attempts: 2, max_plan_steps: 10, max_replans: 2, step_timeout_minutes: 5 };

  constructor(stages: StageDef[], taskContent: string, workflow: { slug: string; version: string; hash: string }) {
    this.stages = stages;
    this.taskContent = taskContent;
    this.workflow = workflow;
    this.openStage(0);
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

  private openStage(index: number): void {
    this.stageIndex = index;
    const stage = this.stage();
    for (const def of stage.steps) {
      this.steps.push({
        key: `${stage.id}.${def.id}`,
        stage: stage.id,
        local: def.id,
        type: def.type,
        source: "DECLARED",
        instruction_step_id: def.id,
        depends_on: (def.depends_on ?? []).map((d) => `${stage.id}.${d}`),
        writes_code: def.writes_code ?? false,
        repository: null,
        actions: def.actions ?? [],
        content: null,
        status: "PENDING",
        start_commit: null,
        resolves: null,
        result_md: null,
        attempts: [],
      });
    }
    this.readiness();
  }

  private mergeState(key: string): string {
    return this.merge?.steps.get(key)?.state ?? "NONE";
  }

  private satisfied(key: string): boolean {
    const d = this.find(key);
    if (this.mergeState(key) === "CONFLICT") {
      const resolve = this.steps.filter((s) => s.resolves?.step_id === key).at(-1);
      return resolve !== undefined && this.satisfied(resolve.key);
    }
    return (d.status === "DONE" || d.status === "NO_OP") && (this.mergeState(key) === "NONE" || this.mergeState(key) === "MERGED");
  }

  private readiness(): void {
    const pendingMerge = this.merge?.anyPending() ?? false;
    for (const step of this.steps.filter((s) => s.status === "PENDING" && s.stage === this.stage().id)) {
      if (step.type !== "synthesis") {
        if (step.depends_on.every((d) => this.satisfied(d))) step.status = "READY";
        continue;
      }
      const others = this.steps.filter((s) => s.stage === step.stage && s.key !== step.key);
      if (others.every((s) => s.status === "DONE" || s.status === "NO_OP") && !pendingMerge) step.status = "READY";
    }
  }

  private inputsFor(step: EngineStep): S["ClaimInput"][] {
    const inputs: S["ClaimInput"][] = [
      { name: "task.md", ref: "task" },
      { name: "transcript.md", ref: "transcript" },
    ];
    for (const [stage] of this.stageResults) inputs.push({ name: `stages/${stage}.md`, ref: `stages/${stage}` });
    const plan = this.steps.find((s) => s.stage === step.stage && s.type === "plan" && s.status === "DONE");
    if (plan && step.type !== "plan") inputs.push({ name: "plan.md", ref: "plan" });
    const deps =
      step.type === "synthesis"
        ? this.steps.filter((s) => s.stage === step.stage && s.key !== step.key && (s.status === "DONE" || s.status === "NO_OP")).map((s) => s.key)
        : step.resolves
          ? [step.resolves.step_id]
          : step.depends_on;
    for (const d of deps) inputs.push({ name: `deps/${d}.md`, ref: `deps/${d}` });
    inputs.push({ name: "attempts.md", ref: "attempts" });
    return inputs;
  }

  private runClaim(): S["ClaimRun"] {
    const merge = this.merge;
    return {
      run_id: this.runId,
      task_id: this.taskId,
      workflow_slug: this.workflow.slug,
      workflow_version: this.workflow.version,
      workflow_hash: this.workflow.hash,
      workspaces: merge ? this.workspaces.map((ws) => ({ ...ws, integration_head: merge.repo(ws.repository).integrationHead })) : [],
      intent: this.workspaces.length > 0 ? null : this.intent,
    };
  }

  claim(): S["Claim"] | null {
    if (this.status !== "RUNNING") return null;
    const id = `0193f000-0000-7000-8000-${String(++this.attemptSeq).padStart(12, "0")}`;
    const lease = new Date(Date.now() + 300_000).toISOString();
    const limits = {
      max_plan_steps: this.limits.max_plan_steps,
      replans_left: this.limits.max_replans,
      step_timeout_minutes: this.limits.step_timeout_minutes,
    };
    const merge = this.merge?.state();
    if (merge && this.merge?.anyPending() && !this.mergeRunning) {
      this.mergeRunning = true;
      this.attempts.set(id, { id, kind: "MERGE", step: null, inputs: [] });
      return { attempt_id: id, kind: "MERGE", lease_expires_at: lease, run: this.runClaim(), step: null, limits, inputs: [], merge };
    }
    const step = this.steps.find((s) => s.status === "READY");
    if (!step) {
      this.attemptSeq--;
      return null;
    }
    step.status = "RUNNING";
    // H6: a declared code-writing step gets the run's only repository at its first claim.
    if (step.writes_code && step.repository === null && this.workspaces.length === 1) step.repository = this.workspaces[0]?.repository ?? null;
    if (step.repository !== null && step.start_commit === null && this.merge) step.start_commit = this.merge.repo(step.repository).integrationHead;
    const inputs = this.inputsFor(step);
    this.attempts.set(id, { id, kind: "STEP", step: step.key, inputs });
    return {
      attempt_id: id,
      kind: "STEP",
      lease_expires_at: lease,
      run: this.runClaim(),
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
        writes_code: step.writes_code,
        repository: step.repository,
        actions: step.actions,
        content: step.content,
        start_commit: step.repository !== null ? step.start_commit : null,
        resolves: step.resolves,
      },
      limits,
      inputs,
      merge: null,
    };
  }

  input(attemptId: string, ref: string): string | null {
    const attempt = this.attempts.get(attemptId);
    if (!attempt || !attempt.inputs.some((i) => i.ref === ref)) return null;
    if (ref === "task") return this.taskContent;
    if (ref === "transcript") return "# Transcript\n\n_None._\n";
    if (ref.startsWith("stages/")) return this.stageResults.get(ref.slice("stages/".length)) ?? "";
    const step = this.find(attempt.step ?? "");
    if (ref === "plan") return this.steps.find((s) => s.stage === step.stage && s.type === "plan")?.result_md ?? "";
    if (ref.startsWith("deps/")) return this.find(ref.slice("deps/".length)).result_md ?? "";
    if (ref === "attempts") {
      if (step.attempts.length === 0) return "# Earlier attempts\n\n_None._\n";
      return `# Earlier attempts\n\n${step.attempts.map((a, i) => `- Attempt ${i + 1} — ${a.status}${a.cause ? ` (${a.cause})` : ""}: ${a.detail ?? "-"}`).join("\n")}\n`;
    }
    return null;
  }

  readonly intentCalls: S["Workspace"][][] = [];

  /** POST intents (protocol.md §7a): synthesis STEP attempts only; set rules; idempotent per step; last one wins. */
  recordIntent(attemptId: string, workspaces: S["Workspace"][]): S["Intent"] {
    this.intentCalls.push(workspaces);
    const attempt = this.attempts.get(attemptId);
    const step = attempt?.step ? this.find(attempt.step) : null;
    if (attempt?.kind !== "STEP" || step?.type !== "synthesis") throw new ApiError(409, "INVALID_STATE", "not a synthesis attempt");
    const rule = setRuleError(workspaces);
    if (rule) throw rule;
    if (this.workspaces.length > 0) throw new ApiError(409, "WORKSPACE_ALREADY_SET", "the run has workspaces");
    if (this.intent?.step_id === step.key && sameSet(this.intent.workspaces, workspaces)) return this.intent;
    this.intent = { step_id: step.key, recorded_at: new Date().toISOString(), workspaces };
    return this.intent;
  }

  conflict(stepKey: string, resolveKey: string): void {
    const conflicted = this.find(stepKey);
    const branch = this.merge?.steps.get(stepKey);
    if (!branch) throw new Error("no merge state");
    const resolve: EngineStep = {
      key: resolveKey,
      stage: conflicted.stage,
      local: resolveKey.slice(conflicted.stage.length + 1),
      type: "resolve",
      source: "RESOLVE",
      instruction_step_id: null,
      depends_on: [],
      writes_code: true,
      repository: branch.repository,
      actions: [],
      content: null,
      status: "PENDING",
      start_commit: null,
      resolves: { step_id: stepKey, branch: branch.branch, head_commit: branch.head_commit },
      result_md: null,
      attempts: [],
    };
    this.steps.push(resolve);
    for (const s of this.steps) if (s.status === "PENDING" && s.depends_on.includes(stepKey)) s.depends_on.push(resolveKey);
    this.readiness();
  }

  mergeChanged(): void {
    this.readiness();
  }

  /** Rejected completions (400/409): the attempt stays RUNNING, as on the server. */
  readonly rejected: { attempt: string; body: S["Completion"]; error: string }[] = [];

  complete(attemptId: string, body: S["Completion"]): S["CompletionAck"] | "LEASE_LOST" {
    const attempt = this.attempts.get(attemptId);
    if (!attempt) return "LEASE_LOST";
    const step = attempt.step ? this.find(attempt.step) : null;
    const error = completionError(body, {
      kind: attempt.kind,
      stepType: step?.type ?? null,
      runWorkspaces: this.workspaces,
      intent: this.intent,
      stepId: step?.key ?? null,
    });
    if (error) {
      this.rejected.push({ attempt: attemptId, body, error: error.message });
      throw error;
    }
    this.attempts.delete(attemptId);
    this.completions.push({ attempt: attemptId, step: attempt.step, body });
    if (attempt.kind === "MERGE") {
      this.mergeRunning = false;
      if (body.outcome === "FAILED" && body.failure?.cause === "INTEGRATION_DIVERGED") this.status = "FAILED";
      this.readiness();
      return { attempt_id: attemptId, status: body.outcome === "DONE" ? "DONE" : "FAILED", step_status: null, run_status: this.status, question_number: null };
    }
    if (!step) throw new Error("a STEP attempt without a step");
    this.applyStep(step, body);
    this.readiness();
    return { attempt_id: attemptId, status: body.outcome, step_status: step.status, run_status: this.status, question_number: null };
  }

  private applyStep(step: EngineStep, body: S["Completion"]): void {
    step.attempts.push({ status: body.outcome, ...(body.failure ? { cause: body.failure.cause, detail: body.failure.detail } : {}) });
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
    // Workspaces are applied before nodes, so nodes can name the repositories they create (protocol.md §8).
    if (body.workspaces) {
      this.workspaces = body.workspaces;
      this.intent = null;
      this.merge = new FakeMergeServer(body.workspaces.map((ws) => ({ ...ws, integration_head: ws.base_commit })));
    }
    const head = body.git?.head_commit;
    if (head && this.merge && step.repository !== null && head !== step.start_commit)
      this.merge.addPending(step.key, `ginkgo/${this.runId}/${step.key}`, head, step.repository);
    if (body.git?.branches_delivered) {
      this.delivered = body.git.branches_delivered;
      this.reason = "BRANCH_DELIVERED";
    }
    for (const node of body.nodes ?? []) {
      this.steps.push({
        key: `${step.stage}.${node.id}`,
        stage: step.stage,
        local: node.id,
        type: "task",
        source: step.type === "plan" ? "PLAN" : "REPLAN",
        instruction_step_id: null,
        depends_on: (node.depends_on ?? []).map((d) => `${step.stage}.${d}`),
        writes_code: node.writes_code ?? false,
        repository: node.repository ?? null,
        actions: node.actions ?? [],
        content: node.content,
        status: "PENDING",
        start_commit: null,
        resolves: null,
        result_md: null,
        attempts: [],
      });
    }
    if (step.type === "synthesis" && (body.stage_result || body.outcome === "NO_OP")) {
      this.stageResults.set(step.stage, body.result_md);
      if (this.stageIndex + 1 < this.stages.length) this.openStage(this.stageIndex + 1);
      else this.status = "DONE";
    }
  }
}
