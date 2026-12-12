// Integration branch creation for a synthesis that returns `workspaces` (G1, MR3, operations.md §Integration branch),
// for the whole set at once:
//   1. check every repository, writing nothing: resolve its checkout (two entries on one checkout are
//      INVALID_OUTPUT), branch names, fetch, base commit (the base branch head when omitted), existing branch;
//   2. recovery per repository (H4): an existing branch at base_commit counts as created when `run.intent` was
//      recorded by this step with an identical entry; any other existing branch fails the whole set
//      (INVALID_OUTPUT), before anything is recorded;
//   3. record the intent once with the whole set (lease-fenced), unless `run.intent` already is exactly this set
//      from this step;
//   4. push only to create the ref (`--force-with-lease=<branch>:`) in every repository that lacks it; a rejected
//      push is fine when origin is now at base_commit, otherwise the whole set is INVALID_OUTPUT.
// The caller completes with the returned `workspaces`, in the order the agent declared them.
// A repository is the agent's choice, so a name Git cannot resolve at all is INVALID_OUTPUT (counted, and the next
// attempt sees why), not NO_ACCESS: excluding every worker for a typo would leave the run waiting forever.
import { ApiError, isLeaseLost } from "../client/api.ts";
import type { Intent, Workspace } from "../client/decode.ts";
import { AttemptFailure, LeaseLost } from "../domain/failure.ts";
import type { WorkspaceRequest } from "../domain/result.ts";
import { retryTransient, type RetryPolicy } from "../lib/retry.ts";
import { unsafeRepositoryUrl, type ResolvedCheckout } from "../services/git/checkouts.ts";
import { isMissingLocalRepository } from "../services/git/git.ts";
import { commitExists, isAncestor, pushBranch, remoteBranch, validIntegrationBranch } from "../services/git/repo.ts";
import { fetchOrFail, isTransient, openCheckout, type RepoLocation } from "./gitAccess.ts";

export interface IntentServer {
  intent(attemptId: string, workspaces: readonly Workspace[]): Promise<Intent>;
}

export interface IntegrationInput {
  attemptId: string;
  stepId: string;
  /** The agent's `workspaces`, already checked against the set rules (domain/decide.ts). */
  requests: readonly WorkspaceRequest[];
  /** `run.intent` from the claim. */
  intent: Intent | null;
  server: IntentServer;
  location: RepoLocation;
  retry: RetryPolicy;
}

interface CheckedRepository {
  checkout: string;
  workspace: Workspace;
  /** Head of the integration branch on origin when it already exists. */
  existing: string | undefined;
}

function invalid(detail: string): AttemptFailure {
  return new AttemptFailure("INVALID_OUTPUT", detail);
}

function sameWorkspace(a: Workspace, b: Workspace): boolean {
  return a.repository === b.repository && a.base_branch === b.base_branch && a.base_commit === b.base_commit && a.integration_branch === b.integration_branch;
}

/** H4: this step's latest intent holds an identical entry for this repository. */
function intentHas(intent: Intent | null, stepId: string, workspace: Workspace): boolean {
  return intent !== null && intent.step_id === stepId && intent.workspaces.some((entry) => sameWorkspace(entry, workspace));
}

/** The stored intent already is this set, from this step, in this order: recording it again changes nothing. */
function intentIsSet(intent: Intent | null, stepId: string, workspaces: readonly Workspace[]): boolean {
  if (intent === null || intent.step_id !== stepId || intent.workspaces.length !== workspaces.length) return false;
  return workspaces.every((ws, i) => {
    const entry = intent.workspaces[i];
    return entry !== undefined && sameWorkspace(entry, ws);
  });
}

async function recordIntent(input: IntegrationInput, workspaces: readonly Workspace[]): Promise<void> {
  try {
    await retryTransient(() => input.server.intent(input.attemptId, workspaces), isTransient, input.retry);
  } catch (error) {
    if (isLeaseLost(error)) throw new LeaseLost({ cause: error });
    if (error instanceof ApiError && (error.code === "WORKSPACE_ALREADY_SET" || error.status === 400))
      throw invalid(`the server refused the workspaces intent: ${error.message}`);
    throw error;
  }
}

async function openRequested(input: IntegrationInput, repository: string): Promise<ResolvedCheckout> {
  if (unsafeRepositoryUrl(repository)) throw invalid(`repository ${JSON.stringify(repository)} is not a valid repository URL`);
  try {
    return await openCheckout(repository, input.location, input.retry);
  } catch (error) {
    if (error instanceof AttemptFailure && error.failureCause === "NO_ACCESS" && isMissingLocalRepository(error.cause)) {
      throw invalid(
        `repository ${JSON.stringify(repository)} matches no checkout in the worker's workspaces and is not a remote URL; use the repository's origin URL`,
      );
    }
    throw error;
  }
}

/** Resolve every repository's checkout; two entries resolving to one checkout are the same repository. */
async function openAll(input: IntegrationInput): Promise<{ request: WorkspaceRequest; checkout: string }[]> {
  const opened: { request: WorkspaceRequest; checkout: string }[] = [];
  const owner = new Map<string, string>();
  for (const request of input.requests) {
    const checkout = (await openRequested(input, request.repository)).path;
    const other = owner.get(checkout);
    if (other !== undefined)
      throw invalid(`repositories ${JSON.stringify(other)} and ${JSON.stringify(request.repository)} are the same checkout (${checkout}); list it once`);
    owner.set(checkout, request.repository);
    opened.push({ request, checkout });
  }
  return opened;
}

async function check(input: IntegrationInput, request: WorkspaceRequest, checkout: string): Promise<CheckedRepository> {
  const repo = JSON.stringify(request.repository);
  if (request.integration_branch === request.base_branch) throw invalid(`integration_branch must differ from base_branch (${repo})`);
  if (!(await validIntegrationBranch(checkout, request.integration_branch))) {
    throw invalid(`integration_branch ${JSON.stringify(request.integration_branch)} is not a valid branch name outside the ginkgo/ namespace`);
  }
  const heads = await fetchOrFail(checkout, [request.base_branch, request.integration_branch], input.retry);
  const baseTip = heads.get(request.base_branch);
  if (baseTip === undefined) throw invalid(`base branch ${request.base_branch} does not exist on origin of ${repo}`);
  const baseCommit = request.base_commit ?? baseTip;
  if (!(await commitExists(checkout, baseCommit)) || !(await isAncestor(checkout, baseCommit, baseTip))) {
    throw invalid(`base_commit ${baseCommit} is not an ancestor of origin/${request.base_branch} (${baseTip}) in ${repo}`);
  }
  const workspace: Workspace = {
    repository: request.repository,
    base_branch: request.base_branch,
    base_commit: baseCommit,
    integration_branch: request.integration_branch,
  };
  return { checkout, workspace, existing: heads.get(request.integration_branch) };
}

function assertRecoverable(input: IntegrationInput, repo: CheckedRepository): void {
  if (repo.existing === undefined) return;
  if (repo.existing === repo.workspace.base_commit && intentHas(input.intent, input.stepId, repo.workspace)) return;
  throw invalid(
    `integration branch ${repo.workspace.integration_branch} already exists on origin of ${JSON.stringify(repo.workspace.repository)} at ${repo.existing}; choose a new branch name for every repository`,
  );
}

async function createRef(input: IntegrationInput, repo: CheckedRepository): Promise<void> {
  const { checkout, workspace } = repo;
  const pushed = await retryTransient(
    () => pushBranch(checkout, workspace.base_commit, workspace.integration_branch, { kind: "lease", expect: null }),
    isTransient,
    input.retry,
  );
  if (pushed === "pushed" || (await remoteBranch(checkout, workspace.integration_branch)) === workspace.base_commit) return;
  throw invalid(
    `integration branch ${workspace.integration_branch} appeared on origin of ${JSON.stringify(workspace.repository)} while it was being created; choose a new branch name`,
  );
}

/** Create (or recover) the integration branch in every repository and return the `workspaces` to complete with. */
export async function createIntegrationBranches(input: IntegrationInput): Promise<Workspace[]> {
  const checked: CheckedRepository[] = [];
  for (const { request, checkout } of await openAll(input)) checked.push(await check(input, request, checkout));
  for (const repo of checked) assertRecoverable(input, repo);
  const workspaces = checked.map((repo) => repo.workspace);
  if (!intentIsSet(input.intent, input.stepId, workspaces)) await recordIntent(input, workspaces);
  for (const repo of checked) if (repo.existing === undefined) await createRef(input, repo);
  return workspaces;
}
