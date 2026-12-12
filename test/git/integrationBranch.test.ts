import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Intent, Workspace } from "../../src/client/decode.ts";
import { AttemptFailure } from "../../src/domain/failure.ts";
import type { WorkspaceRequest } from "../../src/domain/result.ts";
import { createIntegrationBranches, type IntegrationInput } from "../../src/usecases/integrationBranch.ts";
import { createOrigin, pushCommit, remoteHead, sh, type GitFixture } from "../helpers/git.ts";

let fx: GitFixture;
let web: GitFixture;
let intents: Workspace[][];

beforeEach(async () => {
  fx = await createOrigin();
  web = await createOrigin();
  intents = [];
});
afterEach(async () => {
  await fx.cleanup();
  await web.cleanup();
});

const api = (extra: Partial<WorkspaceRequest> = {}): WorkspaceRequest => ({
  repository: fx.origin,
  base_branch: "main",
  integration_branch: "feature/login",
  ...extra,
});
const webRequest = (extra: Partial<WorkspaceRequest> = {}): WorkspaceRequest => ({
  repository: web.origin,
  base_branch: "main",
  integration_branch: "feature/login",
  ...extra,
});
const resolved = (request: WorkspaceRequest, baseCommit: string): Workspace => ({
  repository: request.repository,
  base_branch: request.base_branch,
  base_commit: baseCommit,
  integration_branch: request.integration_branch,
});
const intentOf = (workspaces: Workspace[], stepId = "intake.synthesis"): Intent => ({ step_id: stepId, recorded_at: "2026-12-12T08:00:00.000Z", workspaces });

function input(extra: Partial<IntegrationInput> = {}): IntegrationInput {
  return {
    attemptId: "a1",
    stepId: "intake.synthesis",
    requests: [api()],
    intent: null,
    server: {
      intent: async (_id, workspaces) => {
        intents.push([...workspaces]);
        return intentOf([...workspaces]);
      },
    },
    location: { workspaces: [], reposDir: join(fx.root, "repos") },
    retry: { delaysMs: [] },
    ...extra,
  };
}

async function failure(promise: Promise<unknown>): Promise<AttemptFailure> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  if (!(error instanceof AttemptFailure)) throw new Error(`expected AttemptFailure, got ${String(error)}`);
  return error;
}

describe("integration branch (G1)", () => {
  it("treats a repository Git cannot resolve as the agent's mistake (INVALID_OUTPUT), not NO_ACCESS", async () => {
    for (const repository of ["myrepo", join(fx.root, "missing.git")]) {
      const error = await failure(createIntegrationBranches(input({ requests: [api({ repository })] })));
      expect(error.failureCause).toBe("INVALID_OUTPUT");
      expect(error.detail).toContain("origin URL");
    }
    const unsafe = await failure(createIntegrationBranches(input({ requests: [api({ repository: "--upload-pack=x" })] })));
    expect(unsafe.failureCause).toBe("INVALID_OUTPUT");
    expect(intents).toEqual([]);
  });

  it("records the intent, then creates the branch at the base head", async () => {
    const workspaces = await createIntegrationBranches(input());
    expect(workspaces).toEqual([resolved(api(), fx.base)]);
    expect(intents).toEqual([workspaces]);
    expect(remoteHead(fx, "feature/login")).toBe(fx.base);
  });

  it("uses an explicit base_commit that is an ancestor of the base branch", async () => {
    const tip = await pushCommit(fx, fx.base, "main", { "a.txt": "a\n" });
    const [workspace] = await createIntegrationBranches(input({ requests: [api({ integration_branch: "feature/x", base_commit: fx.base })] }));
    expect(workspace?.base_commit).toBe(fx.base);
    expect(remoteHead(fx, "feature/x")).toBe(fx.base);
    expect(tip).not.toBe(fx.base);
  });

  it("recovers: an existing branch at base_commit with this step's matching intent counts as created", async () => {
    const created = await createIntegrationBranches(input());
    intents = [];
    expect(await createIntegrationBranches(input({ intent: intentOf(created) }))).toEqual(created);
    expect(intents).toEqual([]);
  });

  it("refuses an existing branch at base_commit whose intent belongs to another step", async () => {
    const created = await createIntegrationBranches(input());
    const error = await failure(createIntegrationBranches(input({ intent: intentOf(created, "other.synthesis") })));
    expect(error.failureCause).toBe("INVALID_OUTPUT");
    expect(error.detail).toContain("already exists");
  });

  it("refuses a branch that points at another commit", async () => {
    await pushCommit(fx, fx.base, "feature/login", { "x.txt": "x\n" });
    const error = await failure(createIntegrationBranches(input({ intent: intentOf([resolved(api(), fx.base)]) })));
    expect(error.failureCause).toBe("INVALID_OUTPUT");
    expect(intents).toEqual([]);
  });

  it.each([
    ["a branch in the ginkgo/ namespace", { integration_branch: "ginkgo/mine" }, "not a valid branch name"],
    ["an invalid branch name", { integration_branch: "bad..name" }, "not a valid branch name"],
    ["the base branch itself", { integration_branch: "main" }, "must differ"],
    ["a missing base branch", { base_branch: "nope" }, "does not exist on origin"],
    ["a base commit not on the base branch", { base_commit: "0123456789012345678901234567890123456789" }, "not an ancestor"],
  ])("refuses %s as INVALID_OUTPUT", async (_name, change, message) => {
    const error = await failure(createIntegrationBranches(input({ requests: [api(change)] })));
    expect(error.failureCause).toBe("INVALID_OUTPUT");
    expect(error.detail).toContain(message);
    expect(intents).toEqual([]);
  });

  it("reports NO_ACCESS when the remote refuses access", async () => {
    const remote = createServer((_req, res) => res.writeHead(403).end());
    await new Promise<void>((resolve) => remote.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = remote.address() as AddressInfo;
      const error = await failure(createIntegrationBranches(input({ requests: [api({ repository: `http://127.0.0.1:${port}/acme/app.git` })] })));
      expect(error.failureCause).toBe("NO_ACCESS");
    } finally {
      remote.close();
    }
  });
});

describe("integration branches of a set of repositories (MR3)", () => {
  it("checks every repository, records one intent with the whole set, then creates the branch in each", async () => {
    const webBase = await pushCommit(web, web.base, "develop", { "web.txt": "web\n" });
    const requests = [api(), webRequest({ base_branch: "develop" })];
    const workspaces = await createIntegrationBranches(input({ requests }));
    expect(workspaces).toEqual([resolved(requests[0] ?? api(), fx.base), resolved(requests[1] ?? api(), webBase)]);
    expect(intents).toEqual([workspaces]);
    expect(remoteHead(fx, "feature/login")).toBe(fx.base);
    expect(remoteHead(web, "feature/login")).toBe(webBase);
  });

  it("recovers per repository: one branch created by an earlier attempt, the other still missing", async () => {
    const workspaces = [resolved(api(), fx.base), resolved(webRequest(), web.base)];
    sh(fx.seed, ["push", "--quiet", "origin", `${fx.base}:refs/heads/feature/login`]);
    const result = await createIntegrationBranches(input({ requests: [api(), webRequest()], intent: intentOf(workspaces) }));
    expect(result).toEqual(workspaces);
    expect(intents).toEqual([]);
    expect(remoteHead(web, "feature/login")).toBe(web.base);
  });

  it("records a new intent when the agent changed the set but kept a recoverable repository (H4)", async () => {
    sh(fx.seed, ["push", "--quiet", "origin", `${fx.base}:refs/heads/feature/login`]);
    const result = await createIntegrationBranches(input({ requests: [api(), webRequest()], intent: intentOf([resolved(api(), fx.base)]) }));
    expect(intents).toEqual([result]);
    expect(remoteHead(web, "feature/login")).toBe(web.base);
  });

  it("fails the whole set before recording anything when one repository already has the branch elsewhere", async () => {
    const elsewhere = await pushCommit(web, web.base, "feature/login", { "x.txt": "x\n" });
    const error = await failure(createIntegrationBranches(input({ requests: [api(), webRequest()] })));
    expect(error.failureCause).toBe("INVALID_OUTPUT");
    expect(error.detail).toContain(web.origin);
    expect(error.detail).toContain(elsewhere);
    expect(intents).toEqual([]);
    expect(remoteHead(fx, "feature/login")).toBeNull();
  });

  it("refuses two entries that resolve to the same checkout", async () => {
    const error = await failure(createIntegrationBranches(input({ requests: [api(), api({ repository: `${fx.origin}/` })] })));
    expect(error.failureCause).toBe("INVALID_OUTPUT");
    expect(error.detail).toContain("same checkout");
    expect(intents).toEqual([]);
  });

  it("fails a check of the second repository before anything is recorded or pushed", async () => {
    const error = await failure(createIntegrationBranches(input({ requests: [api(), webRequest({ base_branch: "nope" })] })));
    expect(error.detail).toContain(`does not exist on origin of ${JSON.stringify(web.origin)}`);
    expect(intents).toEqual([]);
    expect(remoteHead(fx, "feature/login")).toBeNull();
  });
});
