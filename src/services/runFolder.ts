// The run folder (NG5): `data/runs/<run_id>/`, the agent's working directory for every step of the run on this
// worker. It is created at the run's first step here and kept across steps, questions to the user and worker
// restarts; retention deletes it 7 days after its run finished (NG10, usecases/retention.ts).
import { mkdir, readdir, rename, stat, utimes } from "node:fs/promises";
import { join } from "node:path";
import { errnoCode } from "../lib/decode.ts";

export interface RunFolder {
  path: string;
  /** True when this call created the folder: nothing of the run's earlier steps is in it. */
  created: boolean;
  /** API 3.5: the resumed run whose folder this call took over (renamed to this run's), or undefined. */
  takenOverFrom?: string;
}

const SAFE = /^[0-9a-fA-F-]{36}$/;

function folderOf(runsRoot: string, runId: string): string {
  if (!SAFE.test(runId)) throw new Error(`unsafe run id ${JSON.stringify(runId)}`);
  return join(runsRoot, runId);
}

async function isDirectory(path: string): Promise<boolean> {
  return stat(path).then(
    (info) => info.isDirectory(),
    (error: unknown) => {
      if (errnoCode(error) === "ENOENT") return false;
      throw error;
    },
  );
}

/**
 * Create the run folder if it is missing, and mark it used now. A run that resumes another (API 3.5, protocol §15)
 * takes over the predecessor's folder when this worker still has it: the predecessor is terminal, so nothing else uses
 * that folder, and the files its closed stages reference stay where their results say they are.
 */
export async function openRunFolder(runsRoot: string, runId: string, resumedFrom: string | null = null): Promise<RunFolder> {
  const path = folderOf(runsRoot, runId);
  if (resumedFrom !== null && !(await isDirectory(path))) {
    const previous = folderOf(runsRoot, resumedFrom);
    if (await isDirectory(previous)) {
      await rename(previous, path);
      await touchRunFolder(path);
      return { path, created: false, takenOverFrom: resumedFrom };
    }
  }
  const made = await mkdir(path, { recursive: true, mode: 0o700 });
  await touchRunFolder(path);
  return { path, created: made !== undefined };
}

/**
 * R-6: whether the run folder holds work of the run (anything besides the worker's own `.ginkgo` record). A release of
 * such a run keeps the hold (API 3.5 `keep_hold`), so the run comes back to this folder instead of an empty one.
 */
export async function hasLocalWork(runsRoot: string, runId: string): Promise<boolean> {
  const entries = await readdir(folderOf(runsRoot, runId)).catch((error: unknown) => {
    if (errnoCode(error) === "ENOENT") return [];
    throw error;
  });
  return entries.some((entry) => entry !== ".ginkgo");
}

/** Refresh the folder's modification time, which retention reads as its last use. */
export async function touchRunFolder(path: string): Promise<void> {
  const now = new Date();
  await utimes(path, now, now);
}
