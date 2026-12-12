// In-memory merge state with the server rules of protocol.md §7 (MR5): one entry per repository of the run, in
// `workspaces` order. The endpoints stay keyed by step_id; the repository comes from the step, and every
// compare-and-set (pending-merge, merged, adopt, conflict) reads and writes only that repository's
// integration_head and pending_merge. Every response is the merge state of the whole run.
import { ApiError } from "../../src/client/api.ts";
import type { ConflictResult, MergeState, PendingStep } from "../../src/client/decode.ts";

interface StepMerge {
  repository: string;
  branch: string;
  head_commit: string;
  state: "PENDING" | "MERGED" | "CONFLICT";
  queued: number;
}

export interface MergeRepoState {
  repository: string;
  integration_branch: string;
  integrationHead: string;
  pendingMergeValue: { step_id: string; head: string; base: string } | null;
}

export interface MergeRepoInit {
  repository: string;
  integration_branch: string;
  integration_head: string;
}

export class FakeMergeServer {
  readonly repos: MergeRepoState[];
  readonly steps = new Map<string, StepMerge>();
  readonly calls: string[] = [];
  readonly resolves: { resolve_step_id: string; repository: string; resolves: PendingStep }[] = [];
  private queue = 0;

  constructor(repos: readonly MergeRepoInit[]) {
    if (repos.length === 0) throw new Error("a merge state needs at least one repository");
    this.repos = repos.map((r) => ({
      repository: r.repository,
      integration_branch: r.integration_branch,
      integrationHead: r.integration_head,
      pendingMergeValue: null,
    }));
  }

  /** The state of `repository` (default: the first one, for single-repository tests). */
  repo(repository?: string): MergeRepoState {
    const found = repository === undefined ? this.repos[0] : this.repos.find((r) => r.repository === repository);
    if (!found) throw new Error(`unknown repository ${String(repository)}`);
    return found;
  }

  /** Integration head of the first repository (single-repository tests). */
  get integrationHead(): string {
    return this.repo().integrationHead;
  }

  addPending(stepId: string, branch: string, head: string, repository = this.repo().repository): void {
    this.repo(repository);
    this.steps.set(stepId, { repository, branch, head_commit: head, state: "PENDING", queued: this.queue++ });
  }

  anyPending(): boolean {
    return [...this.steps.values()].some((s) => s.state === "PENDING");
  }

  state(): MergeState {
    return {
      repositories: this.repos.map((repo) => ({
        repository: repo.repository,
        integration_branch: repo.integration_branch,
        integration_head: repo.integrationHead,
        pending_merge: repo.pendingMergeValue,
        pending: [...this.steps.entries()]
          .filter(([, s]) => s.state === "PENDING" && s.repository === repo.repository)
          .toSorted((a, b) => a[1].queued - b[1].queued)
          .slice(0, 20)
          .map(([step_id, s]) => ({ step_id, branch: s.branch, head_commit: s.head_commit })),
      })),
    };
  }

  private mismatch(message: string): never {
    throw new ApiError(409, "INTEGRATION_HEAD_MISMATCH", message);
  }

  /** The step and the state of its repository (the server derives the repository from the step). */
  private stepRepo(stepId: string): { step: StepMerge | undefined; repo: MergeRepoState | undefined } {
    const step = this.steps.get(stepId);
    return { step, repo: step ? this.repo(step.repository) : undefined };
  }

  private record(stepId: string, head: string): MergeState {
    const { step, repo } = this.stepRepo(stepId);
    if (!step || !repo) this.mismatch("unknown step");
    step.state = "MERGED";
    repo.integrationHead = head;
    repo.pendingMergeValue = null;
    return this.state();
  }

  async pendingMerge(_attempt: string, body: { step_id: string; head: string; base: string }): Promise<MergeState> {
    this.calls.push(`pending-merge ${body.step_id}`);
    const { step, repo } = this.stepRepo(body.step_id);
    if (!step || !repo || repo.integrationHead !== body.base || step.state !== "PENDING") this.mismatch("base or step state");
    repo.pendingMergeValue = { ...body };
    return this.state();
  }

  async merged(_attempt: string, body: { step_id: string; head: string }): Promise<MergeState> {
    this.calls.push(`merged ${body.step_id}`);
    const { step, repo } = this.stepRepo(body.step_id);
    if (step?.state === "MERGED" && repo?.integrationHead === body.head) return this.state();
    if (repo?.pendingMergeValue?.step_id !== body.step_id || repo.pendingMergeValue.head !== body.head) this.mismatch("pending_merge differs");
    return this.record(body.step_id, body.head);
  }

  async adopt(_attempt: string, body: { step_id: string; head: string }): Promise<MergeState> {
    this.calls.push(`adopt ${body.step_id}`);
    const { step, repo } = this.stepRepo(body.step_id);
    if (step?.state === "MERGED" && repo?.integrationHead === body.head) return this.state();
    if (step?.state !== "PENDING") throw new ApiError(409, "INVALID_STATE", "step not pending");
    return this.record(body.step_id, body.head);
  }

  async conflict(_attempt: string, body: { step_id: string }): Promise<ConflictResult> {
    this.calls.push(`conflict ${body.step_id}`);
    const { step, repo } = this.stepRepo(body.step_id);
    if (!step || !repo) throw new ApiError(409, "INVALID_STATE", "unknown step");
    if (step.state === "CONFLICT") {
      const last = this.resolves.filter((r) => r.resolves.step_id === body.step_id).at(-1);
      if (last) return { resolve_step_id: last.resolve_step_id, merge: this.state() };
    }
    if (step.state !== "PENDING") throw new ApiError(409, "INVALID_STATE", "step not pending");
    step.state = "CONFLICT";
    if (repo.pendingMergeValue?.step_id === body.step_id) repo.pendingMergeValue = null;
    const n = this.resolves.filter((r) => r.resolves.step_id === body.step_id).length + 1;
    const resolveId = `${body.step_id}.resolve-${n}`;
    this.resolves.push({
      resolve_step_id: resolveId,
      repository: step.repository,
      resolves: { step_id: body.step_id, branch: step.branch, head_commit: step.head_commit },
    });
    return { resolve_step_id: resolveId, merge: this.state() };
  }
}
