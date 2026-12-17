// The run's agent session (API 3.2): which session a step goes on in, and what the record keeps after it ran.
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolvePaths } from "../src/config/paths.ts";
import type { WorkflowStage } from "../src/domain/workflow.ts";
import { silentLogger } from "../src/lib/log.ts";
import type { Claim, ClaimStep } from "../src/services/ginkgo-client/decode.ts";
import { readRunSession, writeRunSession } from "../src/services/runSession.ts";
import { recordSession, sessionToContinue } from "../src/usecases/stepJob.ts";
import { declaredStepOf } from "../src/usecases/stepPrepare.ts";

const RUN = "0193f000-0000-7000-8000-000000000001";
const HASH = `sha256:${"a".repeat(64)}`;
let dir: string;
let ctx: { paths: ReturnType<typeof resolvePaths>; log: typeof silentLogger };
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ginkgo-session-"));
  ctx = { paths: resolvePaths({ GINKGO_HOME: dir }), log: silentLogger };
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const claim = (actions: string[], hash = HASH) => ({ attempt_id: "A", run: { run_id: RUN, workflow_hash: hash }, step: { actions } }) as unknown as Claim;
const step = (instruction_step_id: string | null) => ({ instruction_step_id }) as ClaimStep;
const folder = (created: boolean) => ({ runFolder: { path: join(dir, "runs", RUN), created } });

describe("run session", () => {
  it("continues the recorded session of the same workflow version, never for a fresh step or a new run folder", async () => {
    expect(await sessionToContinue(ctx, claim([]), folder(false), false)).toBeNull();
    await writeRunSession(ctx.paths.sessions, RUN, { provider: "codex", session_id: "s-1", workflow_hash: HASH, actions: ["evidence"] });
    expect(await sessionToContinue(ctx, claim([]), folder(false), false)).toMatchObject({ provider: "codex", session_id: "s-1" });
    expect(await sessionToContinue(ctx, claim([]), folder(false), true)).toBeNull();
    expect(await sessionToContinue(ctx, claim([]), folder(true), false)).toBeNull();
    expect(await sessionToContinue(ctx, claim([], `sha256:${"b".repeat(64)}`), folder(false), false)).toBeNull();
  });

  it("ignores a record it cannot read", async () => {
    await mkdir(ctx.paths.sessions, { recursive: true });
    await writeFile(join(ctx.paths.sessions, `${RUN}.json`), "{not json");
    expect(await sessionToContinue(ctx, claim([]), folder(false), false)).toBeNull();
  });

  it("adds the step's actions to a resumed session, starts over for a new one, and forgets a session without id", async () => {
    await writeRunSession(ctx.paths.sessions, RUN, { provider: "codex", session_id: "s-1", workflow_hash: HASH, actions: ["evidence"] });
    const before = await readRunSession(ctx.paths.sessions, RUN);
    await recordSession(ctx, claim(["skill-tdd", "evidence"]), before, {
      provider: "codex",
      sessionId: "s-1",
      resumed: true,
      sessionCostUsd: null,
      sessionTokens: { input_tokens: 70, output_tokens: 10, cached_tokens: 40 },
    });
    expect(await readRunSession(ctx.paths.sessions, RUN)).toMatchObject({
      session_id: "s-1",
      actions: ["evidence", "skill-tdd"],
      tokens: { input_tokens: 70, output_tokens: 10, cached_tokens: 40 },
    });
    await recordSession(ctx, claim(["work-item"]), before, { provider: "claude", sessionId: "c-9", resumed: false, sessionCostUsd: 1.25, sessionTokens: null });
    expect(await readRunSession(ctx.paths.sessions, RUN)).toMatchObject({ provider: "claude", session_id: "c-9", actions: ["work-item"], cost_usd: 1.25 });
    await recordSession(ctx, claim([]), null, { provider: "fixture", sessionId: null, resumed: false, sessionCostUsd: null, sessionTokens: null });
    expect(await readRunSession(ctx.paths.sessions, RUN)).toBeNull();
  });

  it("runs a replan synthesis with its declared synthesis's session, and plan nodes with none", () => {
    const stage = {
      id: "do",
      instruction: "stages/do.md",
      steps: [
        { id: "implement", type: "task", instruction: "i.md", depends_on: [], actions: [], session: "continue" },
        { id: "review", type: "synthesis", instruction: "r.md", depends_on: [], actions: [], session: "fresh" },
      ],
    } satisfies WorkflowStage;
    expect(declaredStepOf(step("review"), stage)?.session).toBe("fresh");
    expect(declaredStepOf(step(null), stage)).toBeUndefined();
  });
});
