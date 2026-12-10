// Repository access for an attempt: resolve the checkout and fetch, mapping denied access to NO_ACCESS (X3)
// and retrying transient Git failures with backoff while the lease is held (K25).
import { TransportError } from "../client/api.ts";
import { AttemptFailure } from "../domain/failure.ts";
import { retryTransient, type RetryPolicy } from "../lib/retry.ts";
import { resolveCheckout, type ResolvedCheckout } from "../services/git/checkouts.ts";
import { GitError, isAccessDenied } from "../services/git/git.ts";
import { fetchBranches } from "../services/git/repo.ts";

/** Git or server failures that may succeed when tried again. */
export function isTransient(error: unknown): boolean {
  if (error instanceof TransportError) return true;
  return error instanceof GitError && !isAccessDenied(error);
}

function noAccess(error: unknown, what: string): never {
  if (isAccessDenied(error))
    throw new AttemptFailure("NO_ACCESS", `${what}: ${error instanceof GitError ? error.stderr.trim().slice(0, 500) : String(error)}`, { cause: error });
  if (error instanceof AttemptFailure) throw error;
  throw new AttemptFailure("GIT", `${what}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
}

export interface RepoLocation {
  workspaces: readonly string[];
  reposDir: string;
}

export async function openCheckout(repository: string, location: RepoLocation, retry: RetryPolicy): Promise<ResolvedCheckout> {
  try {
    return await retryTransient(() => resolveCheckout(repository, location.workspaces, location.reposDir), isTransient, retry);
  } catch (error) {
    return noAccess(error, `cannot open repository ${repository}`);
  }
}

export async function fetchOrFail(checkout: string, branches: readonly string[], retry: RetryPolicy): Promise<Map<string, string>> {
  try {
    return await retryTransient(() => fetchBranches(checkout, branches), isTransient, retry);
  } catch (error) {
    return noAccess(error, `cannot fetch ${branches.join(", ")}`);
  }
}
