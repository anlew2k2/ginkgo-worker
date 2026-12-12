// Branch verification at the synthesis that closes the last stage (G7, MR7): every repository whose integration
// head moved past its base commit must have its integration branch on origin at that head (`ls-remote`). All
// match → `git.branches_delivered`; any mismatch → NEEDS_HUMAN naming each repository that does not match.
import type { BranchDelivered, RunWorkspace } from "../client/decode.ts";
import { retryTransient, type RetryPolicy } from "../lib/retry.ts";
import { remoteBranch } from "../services/git/repo.ts";
import { isTransient, openCheckout, type RepoLocation } from "./gitAccess.ts";

export type Delivery = { delivered: true; commit: string } | { delivered: false; explanation: string };

/** G7 for one repository: its integration branch on origin must be at integration_head. */
export async function verifyDelivery(workspace: RunWorkspace, location: RepoLocation, retry: RetryPolicy): Promise<Delivery> {
  const repo = `\`${workspace.repository}\``;
  // A repository this worker cannot open is NO_ACCESS (MR6), not a delivery problem for the user.
  const checkout = (await openCheckout(workspace.repository, location, retry)).path;
  let origin: string | null;
  try {
    origin = await retryTransient(() => remoteBranch(checkout, workspace.integration_branch), isTransient, retry);
  } catch (error) {
    return {
      delivered: false,
      explanation: `${repo}: Ginkgo could not read the integration branch \`${workspace.integration_branch}\` on origin: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (origin === workspace.integration_head) return { delivered: true, commit: origin };
  const where = origin === null ? "is missing on origin" : `is at \`${origin}\` on origin`;
  return {
    delivered: false,
    explanation: `${repo}: the integration branch \`${workspace.integration_branch}\` ${where}, but the run's integration head is \`${workspace.integration_head}\`. Restore it (for example push \`${workspace.integration_head}\` to it).`,
  };
}

/** Repositories whose integration head moved past their base commit, in `workspaces` order. */
export function changedWorkspaces(workspaces: readonly RunWorkspace[]): RunWorkspace[] {
  return workspaces.filter((ws) => ws.integration_head !== ws.base_commit);
}

export type Deliveries = { delivered: true; branches: BranchDelivered[] } | { delivered: false; explanation: string };

/** Verify every changed repository; the explanation of a mismatch names each repository that does not match. */
export async function verifyDeliveries(workspaces: readonly RunWorkspace[], location: RepoLocation, retry: RetryPolicy): Promise<Deliveries> {
  const branches: BranchDelivered[] = [];
  const problems: string[] = [];
  for (const workspace of changedWorkspaces(workspaces)) {
    const delivery = await verifyDelivery(workspace, location, retry);
    if (delivery.delivered) branches.push({ repository: workspace.repository, branch: workspace.integration_branch, commit: delivery.commit });
    else problems.push(delivery.explanation);
  }
  if (problems.length === 0) return { delivered: true, branches };
  const count = problems.length === 1 ? "one repository" : `${problems.length} repositories`;
  return {
    delivered: false,
    explanation: `Ginkgo could not verify the delivered branches of ${count}:\n\n${problems.map((p) => `- ${p}`).join("\n")}\n\nFix them or tell Ginkgo how to proceed, then answer this question to verify every repository again.`,
  };
}
