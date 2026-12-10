import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Intent, Workspace } from "../../src/client/decode.ts";
import { AttemptFailure } from "../../src/domain/failure.ts";
import { createIntegrationBranch, type IntegrationInput } from "../../src/usecases/integrationBranch.ts";
import { createOrigin, pushCommit, remoteHead, type GitFixture } from "../helpers/git.ts";

let fx: GitFixture;
let intents: Workspace[];

beforeEach(async () => {
  fx = await createOrigin();
  intents = [];
});
afterEach(() => fx.cleanup());

function input(extra: Partial<IntegrationInput> = {}): IntegrationInput {
  return {
    attemptId: "a1",
    stepId: "intake.synthesis",
    request: { repository: fx.origin, base_branch: "main", integration_branch: "feature/login" },
    intent: null,
    server: {
      intent: async (_id, ws) => {
        intents.push(ws);
        return { ...ws, step_id: "intake.synthesis", recorded_at: new Date().toISOString() };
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
      const error = await failure(createIntegrationBranch(input({ request: { repository, base_branch: "main", integration_branch: "feature/login" } })));
      expect(error.failureCause).toBe("INVALID_OUTPUT");
      expect(error.detail).toContain("origin URL");
    }
    const unsafe = await failure(
      createIntegrationBranch(input({ request: { repository: "--upload-pack=x", base_branch: "main", integration_branch: "feature/login" } })),
    );
    expect(unsafe.failureCause).toBe("INVALID_OUTPUT");
    expect(intents).toEqual([]);
  });

  it("records the intent, then creates the branch at the base head", async () => {
    const workspace = await createIntegrationBranch(input());
    expect(workspace).toEqual({ repository: fx.origin, base_branch: "main", base_commit: fx.base, integration_branch: "feature/login" });
    expect(intents).toEqual([workspace]);
    expect(remoteHead(fx, "feature/login")).toBe(fx.base);
  });

  it("uses an explicit base_commit that is an ancestor of the base branch", async () => {
    const tip = await pushCommit(fx, fx.base, "main", { "a.txt": "a\n" });
    const workspace = await createIntegrationBranch(
      input({ request: { repository: fx.origin, base_branch: "main", integration_branch: "feature/x", base_commit: fx.base } }),
    );
    expect(workspace.base_commit).toBe(fx.base);
    expect(remoteHead(fx, "feature/x")).toBe(fx.base);
    expect(tip).not.toBe(fx.base);
  });

  it("recovers: an existing branch at base_commit with this step's matching intent counts as created", async () => {
    const ws: Workspace = { repository: fx.origin, base_branch: "main", base_commit: fx.base, integration_branch: "feature/login" };
    const created = await createIntegrationBranch(input());
    expect(created).toEqual(ws);
    intents = [];
    const intent: Intent = { ...ws, step_id: "intake.synthesis", recorded_at: new Date().toISOString() };
    expect(await createIntegrationBranch(input({ intent }))).toEqual(ws);
    expect(intents).toEqual([]);
  });

  it("refuses an existing branch at base_commit whose intent belongs to another step", async () => {
    await createIntegrationBranch(input());
    const intent: Intent = {
      repository: fx.origin,
      base_branch: "main",
      base_commit: fx.base,
      integration_branch: "feature/login",
      step_id: "other.synthesis",
      recorded_at: "x",
    };
    const error = await failure(createIntegrationBranch(input({ intent })));
    expect(error.failureCause).toBe("INVALID_OUTPUT");
    expect(error.detail).toContain("already exists");
  });

  it("refuses a branch that points at another commit", async () => {
    await pushCommit(fx, fx.base, "feature/login", { "x.txt": "x\n" });
    const intent: Intent = {
      repository: fx.origin,
      base_branch: "main",
      base_commit: fx.base,
      integration_branch: "feature/login",
      step_id: "intake.synthesis",
      recorded_at: "x",
    };
    const error = await failure(createIntegrationBranch(input({ intent })));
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
    const request = { repository: fx.origin, base_branch: "main", integration_branch: "feature/login", ...change };
    const error = await failure(createIntegrationBranch(input({ request })));
    expect(error.failureCause).toBe("INVALID_OUTPUT");
    expect(error.detail).toContain(message);
    expect(intents).toEqual([]);
  });

  it("reports NO_ACCESS when the remote refuses access", async () => {
    const remote = createServer((_req, res) => res.writeHead(403).end());
    await new Promise<void>((resolve) => remote.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = remote.address() as AddressInfo;
      const error = await failure(
        createIntegrationBranch(
          input({ request: { repository: `http://127.0.0.1:${port}/acme/app.git`, base_branch: "main", integration_branch: "feature/login" } }),
        ),
      );
      expect(error.failureCause).toBe("NO_ACCESS");
    } finally {
      remote.close();
    }
  });
});
