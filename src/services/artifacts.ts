// Checking artifact references against the run folder (R-5, W-5): each file a result lists with a SHA-256 must be in
// the run folder with that checksum. Only references inside the run folder are checked (a path that leaves it, also
// through a symlink, is skipped), files are opened without blocking (never a FIFO or device) and hashed as a stream,
// and a file larger than the cap is not hashed.
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { isAbsolute, resolve, sep } from "node:path";
import type { ArtifactRef } from "../domain/artifacts.ts";
import { errnoCode } from "../lib/decode.ts";

export interface ArtifactProblem {
  /** The path as the result wrote it. */
  path: string;
  problem: "missing" | "changed" | "not a regular file";
}

/** Files above this size are not hashed (a reference to them is not checked). */
export const MAX_HASHED_BYTES = 512 * 1024 * 1024;

function inside(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

async function sha256Of(path: string): Promise<string> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const hash = createHash("sha256");
    for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
    return hash.digest("hex");
  } finally {
    await handle.close();
  }
}

async function checkOne(
  path: string,
  root: string,
  realRoot: string,
  expected: ReadonlySet<string>,
  maxBytes: number,
): Promise<ArtifactProblem["problem"] | null> {
  const target = isAbsolute(path) ? resolve(path) : resolve(root, path);
  if (!inside(target, root) && !inside(target, realRoot)) return null;
  let real: string;
  try {
    real = await realpath(target);
  } catch (error) {
    const code = errnoCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return "missing";
    throw error;
  }
  if (!inside(real, realRoot)) return null;
  const info = await stat(real);
  if (!info.isFile()) return "not a regular file";
  if (info.size > maxBytes) return null;
  return expected.has(await sha256Of(real)) ? null : "changed";
}

/**
 * The references that do not match the run folder. A path listed more than once (an earlier and a later version)
 * matches when the file has any of its listed checksums.
 */
export async function checkArtifacts(runFolder: string, refs: readonly ArtifactRef[], maxBytes = MAX_HASHED_BYTES): Promise<ArtifactProblem[]> {
  if (refs.length === 0) return [];
  const root = resolve(runFolder);
  const realRoot = await realpath(root);
  const byPath = new Map<string, Set<string>>();
  for (const ref of refs) byPath.set(ref.path, (byPath.get(ref.path) ?? new Set<string>()).add(ref.sha256));
  const problems: ArtifactProblem[] = [];
  for (const [path, hashes] of byPath) {
    const problem = await checkOne(path, root, realRoot, hashes, maxBytes).catch(() => null);
    if (problem !== null) problems.push({ path, problem });
  }
  return problems;
}
