// One STEP job against the fake server with scripted shell providers (R-3): the run's session is recorded only after
// the result passed validation, and a session that takes over from one that failed in the run folder is told so.
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolvePaths } from "../src/config/paths.ts";
import type { Settings } from "../src/config/settings.ts";
import { AttemptFailure } from "../src/domain/failure.ts";
import { silentLogger } from "../src/lib/log.ts";
import { WorkerApi } from "../src/services/ginkgo-client/api.ts";
import type { Claim, Completion } from "../src/services/ginkgo-client/decode.ts";
import type { ProviderAdapter } from "../src/services/providers/types.ts";
import { readRunSession, writeRunSession } from "../src/services/runSession.ts";
import type { Capture } from "../src/services/supervisor/supervisor.ts";
import type { WorkerContext } from "../src/usecases/context.ts";
import { runStepJob } from "../src/usecases/stepJob.ts";
import { FakeEngine } from "./helpers/fakeEngine.ts";
import { FakeServer } from "./helpers/fakeServer.ts";
import { fixtureTask, sampleWorkflow, STAGES, TIMINGS } from "./helpers/loopHarness.ts";

const TOKEN = "gk_w_stepjob-test-token";
const VALID = '# Done\\n\\n```json\\n{"outcome": "DONE"}\\n```\\n';

let dir: string;
let server: FakeServer;
let engine: FakeEngine;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ginkgo-stepjob-"));
  engine = new FakeEngine(STAGES, fixtureTask("steps: {}"), await sampleWorkflow());
  server = new FakeServer(() => engine, TOKEN);
  await server.start();
});

afterEach(async () => {
  await server.stop();
  await rm(dir, { recursive: true, force: true });
});

/** A provider played by a shell script; it prints the session id it ran in, and exit 69 plays `unavailable`. */
function shell(name: string, script: string, env: Record<string, string> = {}): ProviderAdapter {
  return {
    name,
    probe: async () => "1.0.0",
    launch: (input) => ({
      executable: "/bin/sh",
      args: ["-c", script],
      cwd: input.workdir,
      env: {
        ...env,
        PATH: process.env.PATH ?? "/bin",
        RESULT: join(input.attemptDir, "result.md"),
        PROMPT: input.promptPath,
        RESUME: input.resumeSessionId ?? "",
      },
    }),
    parse: (c: Capture) =>
      c.exitCode === 0
        ? { kind: "ok", usage: null, sessionId: c.stdout.trim() || null }
        : { kind: c.exitCode === 69 ? "unavailable" : "error", detail: `exit ${String(c.exitCode)}: ${c.stderr.trim()}`, usage: null },
  };
}

function context(providers: ProviderAdapter[]): WorkerContext {
  const settings = {
    server: { url: server.url },
    worker: { token: TOKEN, name: "t", workspaces: [], max_agents: 1, providers: [], mode: "personal", env_unset: [], models: {} },
  };
  return {
    api: new WorkerApi({ baseUrl: server.url, token: TOKEN, workerVersion: "0.1.0-test" }),
    paths: resolvePaths({ GINKGO_HOME: dir }),
    live: () => ({ settings: settings as Settings, providers }),
    workflowsUrl: `${server.url}/workflows`,
    checkHealth: async () => undefined,
    timings: TIMINGS,
    log: silentLogger,
  };
}

function claimOf(): Claim {
  const claim = engine.claim();
  if (!claim) throw new Error("no claim");
  return claim;
}

async function job(ctx: WorkerContext, claim: Claim): Promise<unknown> {
  return runStepJob(ctx, claim, { attemptId: claim.attempt_id, signal: new AbortController().signal }).catch((error: unknown) => error);
}

describe("STEP job: honest context for a retry or a fallback (R-3)", () => {
  it("AC1: does not record a session whose result is invalid, and forgets a resumed one, so a retry never resumes it", async () => {
    const ctx = context([shell("sh", `printf 'no decision block' > "$RESULT"; if [ -n "$RESUME" ]; then echo "$RESUME"; else echo s-new; fi`)]);
    const fresh = await job(ctx, claimOf());
    expect(fresh instanceof AttemptFailure && fresh.failureCause).toBe("INVALID_OUTPUT");
    expect(await readRunSession(ctx.paths.sessions, engine.runId)).toBeNull();

    // The run's earlier session is resumed and produces an invalid result: it stops being the run's session.
    engine.releaseByUser();
    const claim = claimOf();
    await mkdir(join(ctx.paths.runs, engine.runId), { recursive: true });
    await writeRunSession(ctx.paths.sessions, engine.runId, { provider: "sh", session_id: "s-old", workflow_hash: claim.run.workflow_hash, actions: [] });
    const resumed = await job(ctx, claim);
    expect(resumed instanceof AttemptFailure && resumed.failureCause).toBe("INVALID_OUTPUT");
    expect(await readRunSession(ctx.paths.sessions, engine.runId)).toBeNull();
  });

  it("AC1: records the session once the result passed validation", async () => {
    const ctx = context([shell("sh", `printf '${VALID}' > "$RESULT"; echo s-good`)]);
    const result = await job(ctx, claimOf());
    expect(result).toMatchObject({ outcome: "DONE" });
    expect(await readRunSession(ctx.paths.sessions, engine.runId)).toMatchObject({ provider: "sh", session_id: "s-good" });
  });

  it("AC2: tells the session that takes over which provider failed, for how long, and to check the folder and actions.log", async () => {
    const failing = shell("claude", `echo half > half-done.txt; echo "boom: tests broke" >&2; exit 2`);
    const taking = shell("codex", `cp "$PROMPT" "$(dirname "$RESULT")/seen-prompt.md"; printf '${VALID}' > "$RESULT"; echo s-2`);
    const ctx = context([failing, taking]);
    const claim = claimOf();
    expect(await job(ctx, claim)).toMatchObject({ outcome: "DONE" });
    const attemptDir = join(ctx.paths.attempts, claim.attempt_id);
    const seen = await readFile(join(attemptDir, "seen-prompt.md"), "utf8");
    expect(seen).toBe(await readFile(join(attemptDir, "prompt-takeover.md"), "utf8"));
    expect(seen).toContain("## An earlier try of this step");
    expect(seen).toMatch(/- `claude` ran for \d+ s and failed: exit 2: boom: tests broke/);
    expect(seen).toContain("run `git status`");
    expect(seen).toContain("read `actions.log`");
    expect(await readFile(join(attemptDir, "prompt.md"), "utf8")).not.toContain("An earlier try");
  });

  it("AC2: gives no note after a provider that never ran in the folder (spawn failure or quota before any work)", async () => {
    const unavailable = shell("claude", "exit 69");
    const taking = shell("codex", `cp "$PROMPT" "$(dirname "$RESULT")/seen-prompt.md"; printf '${VALID}' > "$RESULT"; echo s-2`);
    const ctx = context([unavailable, taking]);
    const claim = claimOf();
    expect(await job(ctx, claim)).toMatchObject({ outcome: "DONE" });
    const seen = await readFile(join(ctx.paths.attempts, claim.attempt_id, "seen-prompt.md"), "utf8");
    expect(seen).not.toContain("An earlier try");
  });
});

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const decision = (outcome: string) => `\n\n\`\`\`json\n{"outcome": "${outcome}"}\n\`\`\`\n`;

/** A provider that writes `files` into the run folder and `result` as result.md, copies its prompt and prints `session`. */
function writer(files: Record<string, string>, result: string, session = "s-1"): ProviderAdapter {
  const writes = Object.keys(files)
    .map((name, i) => `printf '%s' "$F${i}" > '${name}'`)
    .join("; ");
  const env: Record<string, string> = { TEXT: result };
  for (const [i, name] of Object.keys(files).entries()) env[`F${i}`] = files[name] ?? "";
  return shell(
    "sh",
    `${writes ? `${writes}; ` : ""}cp "$PROMPT" "$(dirname "$RESULT")/seen-prompt.md"; printf '%s' "$TEXT" > "$RESULT"; echo '${session}'`,
    env,
  );
}

async function deliver(claim: Claim, result: unknown): Promise<void> {
  engine.complete(claim.attempt_id, { ...(result as object), workflow_version: claim.run.workflow_version } as Completion);
}

describe("referenced artifacts and moved runs (R-5)", () => {
  it("AC1: a DONE result listing a file that is missing or differs is INVALID_OUTPUT naming the path; a question is not checked", async () => {
    const changed = await job(context([writer({ "out.md": "v2\n" }, `# Done\n\n- \`out.md\` sha256:${sha("v1\n")}${decision("DONE")}`)]), claimOf());
    expect(changed instanceof AttemptFailure && changed.failureCause).toBe("INVALID_OUTPUT");
    expect(changed instanceof AttemptFailure && changed.detail).toContain("`out.md` (checksum differs)");

    engine.releaseByUser();
    const missing = await job(context([writer({}, `# Done\n\n- \`docs/gone.md\` sha256:${sha("x")}${decision("NO_OP")}`)]), claimOf());
    expect(missing instanceof AttemptFailure && missing.detail).toContain("`docs/gone.md` (missing)");

    engine.releaseByUser();
    const question = await job(context([writer({}, `Which one?\n\n- \`docs/gone.md\` sha256:${sha("x")}${decision("NEEDS_HUMAN")}`)]), claimOf());
    expect(question).toMatchObject({ outcome: "NEEDS_HUMAN" });

    engine.releaseByUser();
    const outside = `- \`../elsewhere.md\` sha256:${sha("x")}\n- \`https://example.com/a.md\` sha256:${sha("x")}`;
    const ok = await job(context([writer({ "out.md": "v1\n" }, `# Done\n\n- \`out.md\` sha256:${sha("v1\n")}\n${outside}${decision("DONE")}`)]), claimOf());
    expect(ok).toMatchObject({ outcome: "DONE" });
  });

  it("AC2: before a step runs, lists in the prompt the files earlier results name that are missing or changed", async () => {
    const plan = claimOf();
    const listed = `# Plan\n\n- \`notes.md\` sha256:${sha("notes\n")}\n- \`gone.md\` sha256:${sha("gone\n")}\n- \`same.md\` sha256:${sha("same\n")}`;
    const ctx = context([writer({ "notes.md": "notes\n", "gone.md": "gone\n", "same.md": "same\n" }, `${listed}${decision("DONE")}`)]);
    const planned = await job(ctx, plan);
    expect(planned).toMatchObject({ outcome: "DONE" });
    await deliver(plan, planned);
    const folder = join(ctx.paths.runs, engine.runId);
    await writeFile(join(folder, "notes.md"), "edited\n");
    await rm(join(folder, "gone.md"));

    const synthesis = claimOf();
    expect(synthesis.step.step_id).toBe("intake.synthesis");
    const next = context([writer({}, `# Synthesis${decision("DONE")}`)]);
    await job(next, synthesis);
    const prompt = await readFile(join(next.paths.attempts, synthesis.attempt_id, "seen-prompt.md"), "utf8");
    expect(prompt).toContain("## Files from earlier results");
    expect(prompt).toContain("- `notes.md`: its checksum differs from the listed one");
    expect(prompt).toContain("- `gone.md`: not in the run folder");
    expect(prompt).not.toContain("`same.md`");
  });

  it("S3: a synthesis that copies its dependencies' file lines is not failed for files changed or made elsewhere", async () => {
    const plan = claimOf();
    const line = `- \`notes.md\` sha256:${sha("notes\n")}`;
    const planned = await job(context([writer({ "notes.md": "notes\n" }, `# Plan\n\n${line}${decision("DONE")}`)]), plan);
    expect(planned).toMatchObject({ outcome: "DONE" });
    await deliver(plan, planned);
    await writeFile(join(dir, "data", "runs", engine.runId, "notes.md"), "edited later\n");
    const synthesis = claimOf();
    const stageDone = '\n\n```json\n{"outcome": "DONE", "stage_result": "PASS"}\n```\n';
    const copied = await job(context([writer({}, `# Intake\n\nFrom the plan:\n${line}${stageDone}`)]), synthesis);
    expect(copied).toMatchObject({ outcome: "DONE" });
  });

  it("AC3: a folder the run left and came back to (A→B→A) is treated as moved: the note is shown and its old session not resumed", async () => {
    const plan = claimOf();
    const ctx = context([writer({}, `# Plan${decision("DONE")}`, "s-A")]);
    const planned = await job(ctx, plan);
    await deliver(plan, planned);
    expect(await readRunSession(ctx.paths.sessions, engine.runId)).toMatchObject({ session_id: "s-A" });
    // Worker B closes the stage.
    const elsewhere = claimOf();
    engine.complete(elsewhere.attempt_id, { outcome: "DONE", stage_result: "PASS", workflow_version: elsewhere.run.workflow_version, result_md: "# Intake" });

    const back = claimOf();
    expect(back.step.step_id).toBe("build.plan");
    const resumes: string[] = [];
    const again = writer({}, `# Plan${decision("DONE")}`, "s-new");
    const recording = {
      ...again,
      launch: (input: Parameters<ProviderAdapter["launch"]>[0]) => (resumes.push(input.resumeSessionId ?? "new"), again.launch(input)),
    };
    expect(await job(context([recording]), back)).toMatchObject({ outcome: "DONE" });
    expect(resumes).toEqual(["new"]);
    const prompt = await readFile(join(ctx.paths.attempts, back.attempt_id, "prompt.md"), "utf8");
    expect(prompt).toContain("This run went on on another worker after it last ran here, so this folder is out of date");
  });

  it("S4: an out-of-date folder stays out of date, and its old session forgotten, after an attempt that did not validate", async () => {
    const plan = claimOf();
    const planned = await job(context([writer({}, `# Plan${decision("DONE")}`, "s-A")]), plan);
    await deliver(plan, planned);
    const elsewhere = claimOf();
    engine.complete(elsewhere.attempt_id, { outcome: "DONE", stage_result: "PASS", workflow_version: elsewhere.run.workflow_version, result_md: "# Intake" });

    const first = claimOf();
    const invalid = await job(context([writer({}, "no decision", "s-bad")]), first);
    expect(invalid instanceof AttemptFailure && invalid.failureCause).toBe("INVALID_OUTPUT");
    expect(await readRunSession(join(dir, "data", "sessions"), engine.runId)).toBeNull();
    engine.releaseByUser();

    const second = claimOf();
    expect(second.step.step_id).toBe("build.plan");
    const resumes: string[] = [];
    const again = writer({}, `# Plan${decision("DONE")}`, "s-new");
    const recording = {
      ...again,
      launch: (input: Parameters<ProviderAdapter["launch"]>[0]) => (resumes.push(input.resumeSessionId ?? "new"), again.launch(input)),
    };
    expect(await job(context([recording]), second)).toMatchObject({ outcome: "DONE" });
    expect(resumes).toEqual(["new"]);
    expect(await readFile(join(dir, "data", "attempts", second.attempt_id, "prompt.md"), "utf8")).toContain("so this folder is out of date");
  });

  it("a folder from before the record (worker upgrade) never gets a partial record, so a later step sees no false note", async () => {
    // The plan ran here before the upgrade: the folder holds its work but no record.
    const plan = claimOf();
    engine.complete(plan.attempt_id, {
      outcome: "DONE",
      nodes: [{ id: "a", content: "Do a.", depends_on: [], actions: [] }],
      workflow_version: plan.run.workflow_version,
      result_md: "# Plan",
    });
    const folder = join(dir, "data", "runs", engine.runId);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "plan-notes.md"), "from before the upgrade\n");

    const task = claimOf();
    expect(task.step.step_id).toBe("intake.a");
    await deliver(task, await job(context([writer({}, `# A${decision("DONE")}`, "s-a")]), task));
    await expect(readFile(join(folder, ".ginkgo", "state.json"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });

    // The synthesis names the plan step, which no record of this folder could list.
    const synthesis = claimOf();
    expect(synthesis.inputs.map((input) => input.ref)).toContain("deps/intake.plan");
    const resumes: string[] = [];
    const stageDone = '\n\n```json\n{"outcome": "DONE", "stage_result": "PASS"}\n```\n';
    const next = writer({}, `# Intake${stageDone}`, "s-a");
    const recording = {
      ...next,
      launch: (input: Parameters<ProviderAdapter["launch"]>[0]) => (resumes.push(input.resumeSessionId ?? "new"), next.launch(input)),
    };
    expect(await job(context([recording]), synthesis)).toMatchObject({ outcome: "DONE" });
    expect(resumes).toEqual(["s-a"]);
    expect(await readFile(join(dir, "data", "attempts", synthesis.attempt_id, "prompt.md"), "utf8")).not.toContain("out of date");
  });

  it("AC3 (control): a folder that did the earlier work itself resumes its session without a note", async () => {
    const synthesisDecision = '\n\n```json\n{"outcome": "DONE", "stage_result": "PASS"}\n```\n';
    for (const [step, text] of [
      ["intake.plan", `# Plan${decision("DONE")}`],
      ["intake.synthesis", `# Intake${synthesisDecision}`],
    ] as const) {
      const claim = claimOf();
      expect(claim.step.step_id).toBe(step);
      const done = await job(context([writer({}, text, "s-A")]), claim);
      expect(done).toMatchObject({ outcome: "DONE" });
      await deliver(claim, done);
    }
    const ctx = context([]);
    const resumes: string[] = [];
    const again = writer({}, `# Plan${decision("DONE")}`, "s-A");
    const recording = {
      ...again,
      launch: (input: Parameters<ProviderAdapter["launch"]>[0]) => (resumes.push(input.resumeSessionId ?? "new"), again.launch(input)),
    };
    const back = claimOf();
    expect(await job(context([recording]), back)).toMatchObject({ outcome: "DONE" });
    expect(resumes).toEqual(["s-A"]);
    const prompt = await readFile(join(ctx.paths.attempts, back.attempt_id, "prompt-continued.md"), "utf8");
    expect(prompt).not.toContain("out of date");
  });
});
