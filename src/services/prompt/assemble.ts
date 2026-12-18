// prompt.md assembly (workflows.md §Ghép prompt): the locked prompts of this package (prompts/), then the step
// instruction from the workflow (or the plan node's content), then `## Actions` numbered in declared order. A
// prompt that continues the run's session (API 3.2) adds continued.md after the boundaries and names, without repeating them, the
// actions that session was already given.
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
  values.moved_note = ctx.movedFromAnotherWorker ? ` ${await fragment(dir, "workdir-moved.md", values)}` : "";
  if (ctx.stepType === "synthesis")
    values.delivery_rule = await fragment(dir, ctx.isLastStage ? "synthesis/last-stage.md" : "synthesis/not-last-stage.md", values);
  const parts: string[] = [];
  for (const name of ["boundaries.md", "workdir.md", "inputs.md", "output.md", `types/${ctx.stepType}.md`]) {
    parts.push(await fragment(dir, name, values));
    if (name === "boundaries.md" && ctx.continued) parts.push(await readTemplate(dir, "continued.md"));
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
