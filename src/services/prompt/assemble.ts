// prompt.md assembly (workflows.md §Ghép prompt): the locked prompts of this package (prompts/), then the step
// instruction from the workflow (or the plan node's content), then `## Actions` numbered in declared order. A
// prompt that continues the run's session (API 3.2) adds continued.md after the boundaries and names, without repeating them, the
// actions that session was already given. A prompt for a session that takes over from one that failed earlier in
// the same attempt adds takeover.md after the working folder rules (R-3); files that earlier results list but the run
// folder does not hold as listed come before it (artifacts.md, R-5). A run folder that went out of date while the run
// went on elsewhere gets workdir-returned.md as its moved note.
// `{{name}}` placeholders exist only in prompts/ and only with KNOWN_PLACEHOLDERS; workflow text is never filled.
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

/** Package-level prompts/ folder (same depth from src/ and dist/). */
export const PROMPTS_DIR = fileURLToPath(new URL("../../../prompts/", import.meta.url));

export const KNOWN_PLACEHOLDERS = [
  "step_id",
  "stage_id",
  "step_type",
  "attempt_dir",
  "result_path",
  "inputs_dir",
  "scratch_dir",
  "run_folder",
  "workspaces",
  "moved_note",
  "replans_left",
  "max_plan_steps",
  "delivery_rule",
  "takeover_list",
  "artifact_problems",
] as const;
export type Placeholder = (typeof KNOWN_PLACEHOLDERS)[number];

const PLACEHOLDER = /\{\{([a-z_]+)\}\}/g;

/** Replace every `{{name}}`; an unknown name or one without a value is a programming error. */
export function fill(template: string, values: Partial<Record<Placeholder, string>>, source: string): string {
  return template.replace(PLACEHOLDER, (_match, name: string) => {
    const known = KNOWN_PLACEHOLDERS.find((p) => p === name);
    if (known === undefined) throw new Error(`${source}: unknown placeholder {{${name}}}`);
    const value = values[known];
    if (value === undefined) throw new Error(`${source}: placeholder {{${name}}} has no value for this step`);
    return value;
  });
}

export interface PromptContext {
  stepType: "plan" | "task" | "synthesis";
  stepId: string;
  stageId: string;
  attemptDir: string;
  resultPath: string;
  inputsDir: string;
  scratchDir: string;
  /** The agent's working directory (NG5). */
  runFolder: string;
  /** The run folder was just created although the run has earlier results: the run moved from another worker (NG4). */
  movedFromAnotherWorker: boolean;
  /** The run folder exists but the run went on elsewhere since it last ran here (A→B→A, R-5). */
  staleFolder?: boolean;
  /** Files that earlier results list with checksums but that the run folder does not hold as listed (R-5). */
  artifactProblems?: readonly { path: string; problem: "missing" | "changed" | "not a regular file" }[];
  /** The configured workspaces the agent may read (`worker.workspaces`). */
  workspaces: readonly string[];
  replansLeft: number;
  maxPlanSteps: number;
  isLastStage: boolean;
  /** The workflow's step instruction, or the plan node's content. */
  instruction: string;
  actions: readonly { id: string; content: string }[];
  /** Scoped actions (fixed skills), delivered as files the agent reads when its work falls within the scope. */
  skills?: readonly { id: string; scope: string; path: string }[];
  /** The prompt goes on in the run's session, which was already given these actions in full. */
  continued?: { actionsGiven: ReadonlySet<string> };
  /** Sessions that ran earlier in this attempt and failed; the agent taking over checks what they left (R-3). */
  takeover?: readonly TakeoverFailure[];
}

/** A provider session that ran in the run folder earlier in the attempt and failed. */
export interface TakeoverFailure {
  provider: string;
  /** True when it went on in the run's earlier session. */
  resumed: boolean;
  durationMs: number;
  /** The provider's error summary. */
  detail: string;
}

/** "45 s", "3 min 12 s", "1 h 5 min". */
export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min ${seconds % 60} s`;
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

const MAX_TAKEOVER_DETAIL = 300;
const MAX_LISTED_ARTIFACTS = 30;
const PROBLEM_TEXT = {
  missing: "not in the run folder",
  changed: "its checksum differs from the listed one; a later step may have changed it on purpose, so check it before you rely on it",
  "not a regular file": "not a regular file",
} as const;

function artifactList(problems: NonNullable<PromptContext["artifactProblems"]>): string {
  const lines = problems.slice(0, MAX_LISTED_ARTIFACTS).map((p) => `- \`${p.path.replace(/`/g, "")}\`: ${PROBLEM_TEXT[p.problem]}`);
  if (problems.length > MAX_LISTED_ARTIFACTS) lines.push(`- and ${problems.length - MAX_LISTED_ARTIFACTS} more`);
  return lines.join("\n");
}

function takeoverList(failures: readonly TakeoverFailure[]): string {
  return failures
    .map((f) => {
      const detail = f.detail.replace(/\s+/g, " ").trim();
      const short = detail.length > MAX_TAKEOVER_DETAIL ? `${detail.slice(0, MAX_TAKEOVER_DETAIL)}…` : detail;
      return `- \`${f.provider}\`${f.resumed ? " (resumed session)" : ""} ran for ${formatDuration(f.durationMs)} and failed: ${short || "no error text"}`;
    })
    .join("\n");
}

async function readTemplate(dir: string, name: string): Promise<string> {
  return (await readFile(join(dir, name), "utf8")).trimEnd();
}

function baseValues(ctx: PromptContext): Partial<Record<Placeholder, string>> {
  return {
    step_id: ctx.stepId,
    stage_id: ctx.stageId,
    step_type: ctx.stepType,
    attempt_dir: ctx.attemptDir,
    result_path: ctx.resultPath,
    inputs_dir: ctx.inputsDir,
    scratch_dir: ctx.scratchDir,
    run_folder: ctx.runFolder,
    workspaces: ctx.workspaces.length > 0 ? ctx.workspaces.map((w) => `\`${w}\``).join(", ") : "none configured",
    replans_left: String(ctx.replansLeft),
    max_plan_steps: String(ctx.maxPlanSteps),
  };
}

async function fragment(dir: string, name: string, values: Partial<Record<Placeholder, string>>): Promise<string> {
  return fill(await readTemplate(dir, name), values, name);
}

/** The full prompt.md text for one attempt. */
export async function assemblePrompt(ctx: PromptContext, dir: string = PROMPTS_DIR): Promise<string> {
  const values = baseValues(ctx);
  const movedNote = ctx.movedFromAnotherWorker ? "workdir-moved.md" : ctx.staleFolder ? "workdir-returned.md" : null;
  values.moved_note = movedNote ? ` ${await fragment(dir, movedNote, values)}` : "";
  if (ctx.artifactProblems && ctx.artifactProblems.length > 0) values.artifact_problems = artifactList(ctx.artifactProblems);
  if (ctx.stepType === "synthesis")
    values.delivery_rule = await fragment(dir, ctx.isLastStage ? "synthesis/last-stage.md" : "synthesis/not-last-stage.md", values);
  if (ctx.takeover && ctx.takeover.length > 0) values.takeover_list = takeoverList(ctx.takeover);
  const parts: string[] = [];
  for (const name of ["boundaries.md", "workdir.md", "inputs.md", "output.md", `types/${ctx.stepType}.md`]) {
    parts.push(await fragment(dir, name, values));
    if (name === "boundaries.md" && ctx.continued) parts.push(await readTemplate(dir, "continued.md"));
    if (name === "workdir.md" && values.artifact_problems !== undefined) parts.push(await fragment(dir, "artifacts.md", values));
    if (name === "workdir.md" && values.takeover_list !== undefined) parts.push(await fragment(dir, "takeover.md", values));
  }
  parts.push(`## Instruction\n\n${ctx.instruction.trim()}`);
  if (ctx.actions.length > 0) {
    const given = ctx.continued?.actionsGiven;
    const numbered = ctx.actions.map((action, i) =>
      given?.has(action.id)
        ? `### ${i + 1}. ${action.id}\n\nGiven in full earlier in this session; it applies as given.`
        : `### ${i + 1}. ${action.id}\n\n${action.content.trim()}`,
    );
    parts.push(`## Actions\n\nDo these actions in order, as part of this step.\n\n${numbered.join("\n\n")}`);
  }
  if (ctx.skills && ctx.skills.length > 0) {
    const listed = ctx.skills.map((skill) => `- \`${skill.id}\` — ${skill.scope} File: \`${skill.path}\``);
    parts.push(`${await readTemplate(dir, "skills.md")}\n\n${listed.join("\n")}`);
  }
  return `${parts.join("\n\n")}\n`;
}
