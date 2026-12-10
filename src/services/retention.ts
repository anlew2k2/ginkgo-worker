// Local data retention (K26): attempt directories and leftover worktrees older than 14 days are deleted at start.
import { readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { errnoCode } from "../lib/decode.ts";

export const RETENTION_MS = 14 * 24 * 60 * 60 * 1000;

/** Delete direct children of `dir` last modified before `now - maxAgeMs`; returns their names. */
export async function pruneOlderThan(dir: string, maxAgeMs: number, now = Date.now()): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return [];
    throw new Error(`cannot read ${dir}`, { cause: error });
  }
  const removed: string[] = [];
  for (const name of names) {
    const path = join(dir, name);
    const info = await stat(path).catch(() => null);
    if (info && now - info.mtimeMs > maxAgeMs) {
      await rm(path, { recursive: true, force: true });
      removed.push(name);
    }
  }
  return removed;
}
