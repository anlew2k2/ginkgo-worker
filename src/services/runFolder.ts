// The run folder (NG5): `data/runs/<run_id>/`, the agent's working directory for every step of the run on this
// worker. It is created at the run's first step here and kept across steps, questions to the user and worker
// restarts; retention deletes it 7 days after its run finished (NG10, usecases/retention.ts).
import { mkdir, utimes } from "node:fs/promises";
import { join } from "node:path";

export interface RunFolder {
  path: string;
  /** True when this call created the folder: nothing of the run's earlier steps is in it. */
  created: boolean;
}

const SAFE = /^[0-9a-fA-F-]{36}$/;

/** Create the run folder if it is missing, and mark it used now. */
export async function openRunFolder(runsRoot: string, runId: string): Promise<RunFolder> {
  if (!SAFE.test(runId)) throw new Error(`unsafe run id ${JSON.stringify(runId)}`);
  const path = join(runsRoot, runId);
  const made = await mkdir(path, { recursive: true, mode: 0o700 });
  await touchRunFolder(path);
  return { path, created: made !== undefined };
}

/** Refresh the folder's modification time, which retention reads as its last use. */
export async function touchRunFolder(path: string): Promise<void> {
  const now = new Date();
  await utimes(path, now, now);
}
