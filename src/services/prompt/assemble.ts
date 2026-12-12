// prompt.md assembly (workflows.md §Ghép prompt): the locked prompts of this package (prompts/), then the step
// instruction from the workflow (or the plan node's content), then `## Actions` numbered in declared order.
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
  "worktree",
  "workspaces",
  "step_branch",
  "start_commit",
  "resume_head",
  "resume_note",
  "repository",
  "base_branch",
  "base_commit",
  "integration_branch",
  "integration_head",
  "replans_left",
  "max_plan_steps",
  "resolve_step",
  "resolve_branch",
  "resolve_head",
  "git_rules",
  "workspace_list",
  "workspace_line",
  "workspace_rule",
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

export type GitMode =
  | { mode: "write"; stepBranch: string; startCommit: string; /** Head of the work an earlier attempt kept, if resumed. */ resumedFrom: string | null }
  | { mode: "read" }
  | { mode: "none" };

export interface PromptWorkspace {
  repository: string;
  base_branch: string;
  base_commit: string;
  integration_branch: string;
  integration_head: string;
  /** Read-only steps: the repository's worktree inside the working directory (MR8). */
  folder?: string;
}

export interface PromptContext {
  stepType: "plan" | "task" | "synthesis" | "resolve";
  stepId: string;
  stageId: string;
  attemptDir: string;
  resultPath: string;
  inputsDir: string;
  scratchDir: string;
  workdir: string;
  /** The configured parent workspaces (`worker.workspaces`). */
  workspaces: readonly string[];
  git: GitMode;
  /** The run's repositories in `workspaces` order; empty while the run has none (MR1). */
  runWorkspaces: readonly PromptWorkspace[];
  /** The repository a code-writing or RESOLVE step changes (MR4); null for other steps. */
  stepWorkspace: PromptWorkspace | null;
  replansLeft: number;
  maxPlanSteps: number;
  isLastStage: boolean;
  resolve: { stepId: string; branch: string; head: string } | null;
  /** The workflow's step instruction, or the plan node's content; null for RESOLVE. */
  instruction: string | null;
  actions: readonly { id: string; content: string }[];
}

async function readTemplate(dir: string, name: string): Promise<string> {
  return (await readFile(join(dir, name), "utf8")).trimEnd();
}

/** One Markdown line per repository of the run: base, integration branch and head, and the read-only folder. */
export function workspaceList(workspaces: readonly PromptWorkspace[]): string {
  return workspaces
    .map((ws) => {
      const folder = ws.folder === undefined ? "" : `; read-only worktree at \`${ws.folder}\``;
      return `- \`${ws.repository}\`: base branch \`${ws.base_branch}\` at \`${ws.base_commit}\`, integration branch \`${ws.integration_branch}\` at integration head \`${ws.integration_head}\`${folder}`;
    })
    .join("\n");
}

function baseValues(ctx: PromptContext): Partial<Record<Placeholder, string>> {
  const ws = ctx.stepWorkspace;
  const values: Partial<Record<Placeholder, string>> = {
    step_id: ctx.stepId,
    stage_id: ctx.stageId,
    step_type: ctx.stepType,
    attempt_dir: ctx.attemptDir,
    result_path: ctx.resultPath,
    inputs_dir: ctx.inputsDir,
    scratch_dir: ctx.scratchDir,
    worktree: ctx.workdir,
    workspaces: ctx.workspaces.length > 0 ? ctx.workspaces.map((w) => `\`${w}\``).join(", ") : "none",
    replans_left: String(ctx.replansLeft),
    max_plan_steps: String(ctx.maxPlanSteps),
  };
  if (ctx.runWorkspaces.length > 0) values.workspace_list = workspaceList(ctx.runWorkspaces);
  if (ws)
    Object.assign(values, {
      repository: ws.repository,
      base_branch: ws.base_branch,
      base_commit: ws.base_commit,
      integration_branch: ws.integration_branch,
      integration_head: ws.integration_head,
    });
  if (ctx.git.mode === "write") Object.assign(values, { step_branch: ctx.git.stepBranch, start_commit: ctx.git.startCommit });
  if (ctx.resolve) Object.assign(values, { resolve_step: ctx.resolve.stepId, resolve_branch: ctx.resolve.branch, resolve_head: ctx.resolve.head });
  return values;
}

async function fragment(dir: string, name: string, values: Partial<Record<Placeholder, string>>): Promise<string> {
  return fill(await readTemplate(dir, name), values, name);
}

/** The full prompt.md text for one attempt. */
export async function assemblePrompt(ctx: PromptContext, dir: string = PROMPTS_DIR): Promise<string> {
  const values = baseValues(ctx);
  values.resume_note = "";
  if (ctx.git.mode === "write" && ctx.git.resumedFrom !== null)
    values.resume_note = ` ${await fragment(dir, "git/resumed.md", { ...values, resume_head: ctx.git.resumedFrom })}`;
  values.git_rules = await fragment(dir, `git/${ctx.git.mode}.md`, values);
  const hasWorkspaces = ctx.runWorkspaces.length > 0;
  values.workspace_line = await fragment(dir, hasWorkspaces ? "workspace/present.md" : "workspace/absent.md", values);
  if (ctx.stepType === "synthesis") {
    values.workspace_rule = await fragment(dir, hasWorkspaces ? "synthesis/workspace-set.md" : "synthesis/workspace-open.md", values);
    values.delivery_rule = await fragment(dir, ctx.isLastStage ? "synthesis/last-stage.md" : "synthesis/not-last-stage.md", values);
  }
  const parts: string[] = [];
  for (const name of ["boundaries.md", "inputs.md", "output.md", `types/${ctx.stepType}.md`]) parts.push(await fragment(dir, name, values));
  if (ctx.instruction !== null) parts.push(`## Instruction\n\n${ctx.instruction.trim()}`);
  if (ctx.actions.length > 0) {
    const numbered = ctx.actions.map((action, i) => `### ${i + 1}. ${action.id}\n\n${action.content.trim()}`);
    parts.push(`## Actions\n\nDo these actions in order, as part of this step.\n\n${numbered.join("\n\n")}`);
  }
  return `${parts.join("\n\n")}\n`;
}
