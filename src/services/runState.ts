// The run folder's own record (R-5, W-7): `<run folder>/.ginkgo/state.json` lists the run's earlier work this folder
// has seen: steps and stages completed here, and the earlier work named by the claims of steps that ran here. A claim
// that names earlier work the record does not hold means the run went on elsewhere after it last ran here (A→B→A): the
// folder is out of date, so the step is told so and does not resume the folder's old session. The record lives in the
// folder, so it goes when the folder goes. Only a new folder starts a record: a folder from before this record has none
// and is never out of date, since what it saw is unknown (artifact checks still cover its files).
import { join } from "node:path";
import type { Claim, Outcome } from "./ginkgo-client/decode.ts";
import { isRecord } from "../lib/decode.ts";
import { readIfExists, writeAtomic } from "../lib/files.ts";

export const RUN_STATE_FILE = join(".ginkgo", "state.json");

/** Keys of earlier work: `step:<step_id>`, `stage:<stage_id>` (its result), `plan:<stage_id>` (its plan). */
export function earlierWorkKeys(claim: Pick<Claim, "inputs" | "step">): string[] {
  const keys: string[] = [];
  for (const input of claim.inputs) {
    if (input.ref.startsWith("deps/")) keys.push(`step:${input.ref.slice("deps/".length)}`);
    else if (input.ref.startsWith("stages/")) keys.push(`stage:${input.ref.slice("stages/".length)}`);
    else if (input.ref === "plan") keys.push(`plan:${claim.step.stage_id}`);
  }
  return keys;
}

/** Keys of the work a step completed here, from its result. */
export function completedWorkKeys(
  claim: Pick<Claim, "step">,
  result: { outcome: Outcome; stage_result?: string | undefined; nodes?: readonly unknown[] | undefined },
): string[] {
  if (result.outcome !== "DONE" && result.outcome !== "NO_OP") return [];
  const step = claim.step;
  const keys = [`step:${step.step_id}`];
  if (step.type === "plan") keys.push(`plan:${step.stage_id}`);
  if (step.type === "synthesis" && (result.stage_result !== undefined || result.outcome === "NO_OP")) keys.push(`stage:${step.stage_id}`);
  return keys;
}

/** The keys the folder's record holds, or null when it has none (or it cannot be read). */
export async function readRunState(runFolder: string): Promise<Set<string> | null> {
  const text = await readIfExists(join(runFolder, RUN_STATE_FILE)).catch(() => null);
  if (text === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(value) || !Array.isArray(value.seen)) return null;
  return new Set(value.seen.filter((key): key is string => typeof key === "string"));
}

/** Start an empty record in a new folder. */
export async function startRunState(runFolder: string): Promise<void> {
  await writeRecord(runFolder, new Set());
}

/**
 * Add `keys` to the folder's record. A folder without a readable record keeps none: it is from before the record
 * existed (or its record broke), so the earlier work it saw is unknown, and a record started now would list only part
 * of it and make the next step's earlier work look done elsewhere.
 */
export async function addRunState(runFolder: string, keys: readonly string[]): Promise<void> {
  const seen = await readRunState(runFolder);
  if (seen === null) return;
  const before = seen.size;
  for (const key of keys) seen.add(key);
  if (seen.size === before) return;
  await writeRecord(runFolder, seen);
}

async function writeRecord(runFolder: string, seen: ReadonlySet<string>): Promise<void> {
  await writeAtomic(join(runFolder, RUN_STATE_FILE), `${JSON.stringify({ seen: [...seen].toSorted() }, null, 2)}\n`);
}
