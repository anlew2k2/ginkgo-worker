// In-memory merge state with the server rules of protocol.md §7 (pending-merge CAS, merged, adopt, conflict).
import { ApiError } from "../../src/client/api.ts";
import type { ConflictResult, MergeState, PendingStep } from "../../src/client/decode.ts";

interface StepMerge {
  branch: string;
  head_commit: string;
  state: "PENDING" | "MERGED" | "CONFLICT";
  queued: number;
}

export class FakeMergeServer {
  integrationHead: string;
  pendingMergeValue: { step_id: string; head: string; base: string } | null = null;
  readonly steps = new Map<string, StepMerge>();
  readonly calls: string[] = [];
  readonly resolves: { resolve_step_id: string; resolves: PendingStep }[] = [];
  private queue = 0;

  constructor(integrationHead: string) {
    this.integrationHead = integrationHead;
  }

  addPending(stepId: string, branch: string, head: string): void {
    this.steps.set(stepId, { branch, head_commit: head, state: "PENDING", queued: this.queue++ });
  }

  state(): MergeState {
    const pending = [...this.steps.entries()]
      .filter(([, s]) => s.state === "PENDING")
      .toSorted((a, b) => a[1].queued - b[1].queued)
      .slice(0, 20)
      .map(([step_id, s]) => ({ step_id, branch: s.branch, head_commit: s.head_commit }));
    return { integration_head: this.integrationHead, pending_merge: this.pendingMergeValue, pending };
  }

  private mismatch(message: string): never {
    throw new ApiError(409, "INTEGRATION_HEAD_MISMATCH", message);
  }

  private record(stepId: string, head: string): MergeState {
    const step = this.steps.get(stepId);
    if (!step) this.mismatch("unknown step");
    step.state = "MERGED";
    this.integrationHead = head;
    this.pendingMergeValue = null;
    return this.state();
  }

  async pendingMerge(_attempt: string, body: { step_id: string; head: string; base: string }): Promise<MergeState> {
    this.calls.push(`pending-merge ${body.step_id}`);
    if (this.integrationHead !== body.base || this.steps.get(body.step_id)?.state !== "PENDING") this.mismatch("base or step state");
    this.pendingMergeValue = { ...body };
    return this.state();
  }

  async merged(_attempt: string, body: { step_id: string; head: string }): Promise<MergeState> {
    this.calls.push(`merged ${body.step_id}`);
    if (this.steps.get(body.step_id)?.state === "MERGED" && this.integrationHead === body.head) return this.state();
    if (this.pendingMergeValue?.step_id !== body.step_id || this.pendingMergeValue.head !== body.head) this.mismatch("pending_merge differs");
    return this.record(body.step_id, body.head);
  }

  async adopt(_attempt: string, body: { step_id: string; head: string }): Promise<MergeState> {
    this.calls.push(`adopt ${body.step_id}`);
    const step = this.steps.get(body.step_id);
    if (step?.state === "MERGED" && this.integrationHead === body.head) return this.state();
    if (step?.state !== "PENDING") this.mismatch("step not pending");
    return this.record(body.step_id, body.head);
  }

  async conflict(_attempt: string, body: { step_id: string }): Promise<ConflictResult> {
    this.calls.push(`conflict ${body.step_id}`);
    const step = this.steps.get(body.step_id);
    if (!step) this.mismatch("unknown step");
    if (step.state === "CONFLICT") {
      const last = this.resolves.filter((r) => r.resolves.step_id === body.step_id).at(-1);
      if (last) return { resolve_step_id: last.resolve_step_id, merge: this.state() };
    }
    if (step.state !== "PENDING") this.mismatch("step not pending");
    step.state = "CONFLICT";
    if (this.pendingMergeValue?.step_id === body.step_id) this.pendingMergeValue = null;
    const n = this.resolves.filter((r) => r.resolves.step_id === body.step_id).length + 1;
    const resolveId = `${body.step_id}.resolve-${n}`;
    this.resolves.push({ resolve_step_id: resolveId, resolves: { step_id: body.step_id, branch: step.branch, head_commit: step.head_commit } });
    return { resolve_step_id: resolveId, merge: this.state() };
  }
}
