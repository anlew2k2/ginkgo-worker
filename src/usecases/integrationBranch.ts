// Integration branch creation for a synthesis that returns `workspace` (G1, operations.md §Integration branch):
// check → record intent (lease-fenced) → push only to create the ref (`--force-with-lease=<branch>:`) →
// the caller completes with `workspace`. Recovery: a branch already at base_commit with a matching intent of
// this step counts as created; any other existing branch, or a failed check, is INVALID_OUTPUT.
// The repository is the agent's choice, so a name Git cannot resolve at all is INVALID_OUTPUT (counted, and the
// next attempt sees why), not NO_ACCESS: excluding every worker for a typo would leave the run waiting forever.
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
  intent(attemptId: string, workspace: Workspace): Promise<Intent>;
}

export interface IntegrationInput {
  attemptId: string;
  stepId: string;
  request: WorkspaceRequest;
  /** `run.intent` from the claim. */
  intent: Intent | null;
  server: IntentServer;
  location: RepoLocation;
  retry: RetryPolicy;
}

function invalid(detail: string): AttemptFailure {
  return new AttemptFailure("INVALID_OUTPUT", detail);
}

function intentMatches(intent: Intent | null, stepId: string, ws: Workspace): boolean {
  return (
    intent !== null &&
    intent.step_id === stepId &&
    intent.repository === ws.repository &&
    intent.base_branch === ws.base_branch &&
    intent.base_commit === ws.base_commit &&
    intent.integration_branch === ws.integration_branch
  );
}

async function recordIntent(input: IntegrationInput, workspace: Workspace): Promise<void> {
  try {
    await retryTransient(() => input.server.intent(input.attemptId, workspace), isTransient, input.retry);
  } catch (error) {
    if (isLeaseLost(error)) throw new LeaseLost({ cause: error });
    if (error instanceof ApiError && (error.code === "WORKSPACE_ALREADY_SET" || error.status === 400))
      throw invalid(`the server refused the workspace intent: ${error.message}`);
    throw error;
  }
}

async function openRequested(input: IntegrationInput): Promise<ResolvedCheckout> {
  const repository = input.request.repository;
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

/** Create (or recover) the integration branch and return the workspace to send with `complete`. */
export async function createIntegrationBranch(input: IntegrationInput): Promise<Workspace> {
  const { request } = input;
  const checkout = await openRequested(input);
  if (request.integration_branch === request.base_branch) throw invalid("integration_branch must differ from base_branch");
  if (!(await validIntegrationBranch(checkout.path, request.integration_branch))) {
    throw invalid(`integration_branch ${JSON.stringify(request.integration_branch)} is not a valid branch name outside the ginkgo/ namespace`);
  }
  const heads = await fetchOrFail(checkout.path, [request.base_branch, request.integration_branch], input.retry);
  const baseTip = heads.get(request.base_branch);
  if (baseTip === undefined) throw invalid(`base branch ${request.base_branch} does not exist on origin`);
  const baseCommit = request.base_commit ?? baseTip;
  if (!(await commitExists(checkout.path, baseCommit)) || !(await isAncestor(checkout.path, baseCommit, baseTip))) {
    throw invalid(`base_commit ${baseCommit} is not an ancestor of origin/${request.base_branch} (${baseTip})`);
  }
  const workspace: Workspace = {
    repository: request.repository,
    base_branch: request.base_branch,
    base_commit: baseCommit,
    integration_branch: request.integration_branch,
  };
  const existing = heads.get(request.integration_branch);
  if (existing !== undefined) {
    if (existing === baseCommit && intentMatches(input.intent, input.stepId, workspace)) return workspace;
    throw invalid(`integration branch ${request.integration_branch} already exists on origin at ${existing}; choose a new branch name`);
  }
  await recordIntent(input, workspace);
  const pushed = await retryTransient(
    () => pushBranch(checkout.path, baseCommit, request.integration_branch, { kind: "lease", expect: null }),
    isTransient,
    input.retry,
  );
  if (pushed === "rejected" && (await remoteBranch(checkout.path, request.integration_branch)) === baseCommit) return workspace;
  if (pushed === "rejected")
    throw invalid(`integration branch ${request.integration_branch} appeared on origin while it was being created; choose a new branch name`);
  return workspace;
}
