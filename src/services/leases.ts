// Attempts this worker holds a lease on, one file per attempt under data/leases/. Written at claim and removed
// once the attempt is completed or abandoned; a restarted worker completes STEP leftovers FAILED/HARNESS (G8).
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { asOneOf, asRecord, asString, errnoCode } from "../lib/decode.ts";
import { readIfExists, writeAtomic } from "../lib/files.ts";

export interface LeaseEntry {
  attempt_id: string;
  kind: "STEP" | "MERGE";
  step_id: string | null;
  workflow_version: string;
  claimed_at: string;
}

const SAFE = /^[0-9a-fA-F-]{36}$/;

function path(dir: string, attemptId: string): string {
  if (!SAFE.test(attemptId)) throw new Error(`unsafe attempt id ${JSON.stringify(attemptId)}`);
  return join(dir, `${attemptId}.json`);
}

export async function recordLease(dir: string, entry: LeaseEntry): Promise<void> {
  await writeAtomic(path(dir, entry.attempt_id), `${JSON.stringify(entry)}\n`);
}

export async function releaseLease(dir: string, attemptId: string): Promise<void> {
  await rm(path(dir, attemptId), { force: true });
}

function decode(value: unknown): LeaseEntry {
  const r = asRecord(value, "lease");
  return {
    attempt_id: asString(r.attempt_id, "lease.attempt_id", { pattern: SAFE }),
    kind: asOneOf(r.kind, "lease.kind", ["STEP", "MERGE"] as const),
    step_id: r.step_id === null ? null : asString(r.step_id, "lease.step_id"),
    workflow_version: asString(r.workflow_version, "lease.workflow_version"),
    claimed_at: asString(r.claimed_at, "lease.claimed_at"),
  };
}

/** Recorded leases; undecodable files are removed. */
export async function listLeases(dir: string): Promise<LeaseEntry[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return [];
    throw new Error(`cannot read ${dir}`, { cause: error });
  }
  const entries: LeaseEntry[] = [];
  for (const name of names.filter((n) => n.endsWith(".json"))) {
    const text = await readIfExists(join(dir, name));
    if (text === null) continue;
    try {
      entries.push(decode(JSON.parse(text)));
    } catch {
      await rm(join(dir, name), { force: true });
    }
  }
  return entries;
}
