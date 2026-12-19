// The attempt directory layout and input files (workflows.md §Ghép prompt): inputs/<name> for each input of
// the claim, plus inputs/stage.md from the workflow. The agent works in the run folder (runFolder.ts), not here.
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isSafeRelativePath } from "../domain/workflow.ts";

export interface AttemptDirs {
  root: string;
  inputs: string;
  scratch: string;
  prompt: string;
  /** The shorter prompt for a step that goes on in the run's session (API 3.2). */
  promptContinued: string;
  /** The prompt for a new session that takes over after a failed one in the same attempt (R-3). */
  promptTakeover: string;
  result: string;
  /** The step's scoped actions (fixed skills), one file each, read by the agent when its work is in scope. */
  skills: string;
}

export function attemptDirs(attemptsRoot: string, attemptId: string): AttemptDirs {
  const root = join(attemptsRoot, attemptId);
  return {
    root,
    inputs: join(root, "inputs"),
    scratch: join(root, "scratch"),
    prompt: join(root, "prompt.md"),
    promptContinued: join(root, "prompt-continued.md"),
    promptTakeover: join(root, "prompt-takeover.md"),
    result: join(root, "result.md"),
    skills: join(root, "skills"),
  };
}

export async function createAttemptDirs(dirs: AttemptDirs): Promise<void> {
  for (const dir of [dirs.root, dirs.inputs, dirs.scratch]) await mkdir(dir, { recursive: true, mode: 0o700 });
}

/** Write one input file; `name` comes from the server and must stay inside inputs/. */
export async function writeInput(dirs: AttemptDirs, name: string, content: string): Promise<void> {
  if (!isSafeRelativePath(name) || !name.endsWith(".md")) throw new Error(`unsafe input name ${JSON.stringify(name)}`);
  const path = join(dirs.inputs, name);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, content, { mode: 0o600 });
}
