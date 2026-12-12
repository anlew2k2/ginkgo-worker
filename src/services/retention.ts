// Local data on disk for retention (K26, NG10): attempt directories are deleted by age; run folders are listed
// with their last modification so the use case can decide from the runs' statuses on the server.
import { readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { errnoCode } from "../lib/decode.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
/** Attempt directories: 14 days after their last change. */
export const RETENTION_MS = 14 * DAY_MS;
/** Run folders of finished runs: 7 days after the run finished (NG10). */
export const RUN_RETENTION_MS = 7 * DAY_MS;
/** Run folders of runs the server does not report: 30 days after their last change (NG10). */
export const UNKNOWN_RUN_RETENTION_MS = 30 * DAY_MS;

export interface Child {
  name: string;
  path: string;
  mtimeMs: number;
}

/** Direct children of `dir` with their modification time; none when `dir` does not exist. */
export async function listChildren(dir: string): Promise<Child[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return [];
    throw new Error(`cannot read ${dir}`, { cause: error });
  }
  const children: Child[] = [];
  for (const name of names) {
    const path = join(dir, name);
    const info = await stat(path).catch(() => null);
    if (info) children.push({ name, path, mtimeMs: info.mtimeMs });
  }
  return children;
}

export async function removeChild(child: Child): Promise<void> {
  await rm(child.path, { recursive: true, force: true });
}

/** Delete direct children of `dir` last modified before `now - maxAgeMs`; returns their names. */
export async function pruneOlderThan(dir: string, maxAgeMs: number, now = Date.now()): Promise<string[]> {
  const removed: string[] = [];
  for (const child of await listChildren(dir)) {
    if (now - child.mtimeMs <= maxAgeMs) continue;
    await removeChild(child);
    removed.push(child.name);
  }
  return removed;
}
