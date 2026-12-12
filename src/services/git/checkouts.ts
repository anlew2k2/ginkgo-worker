// Finding the checkout of a workspace repository: a checkout below `worker.workspaces` whose `origin` URL
// matches (searched a few folders deep, never following symlinks), else a clone kept under data/repos/.
// Existing user checkouts are never changed except for remote-tracking refs and engine worktrees.
// The scan (folders and their origins) is cached in the process per workspace list (MR11): a run touches several
// repositories per attempt, and walking the parent workspaces each time is slow. A miss, or a cached checkout
// whose origin no longer matches, scans again once before cloning; `clearCheckoutCache` drops it (SIGHUP).
import { createHash } from "node:crypto";
import { lstat, mkdir, readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { errnoCode } from "../../lib/decode.ts";
import { git, GitError } from "./git.ts";

export const CHECKOUT_SEARCH_DEPTH = 4;
const MAX_VISITED = 10_000;
const SKIPPED = new Set(["node_modules", "vendor", "target", "dist", "build"]);

async function isCheckout(dir: string): Promise<boolean> {
  try {
    await lstat(join(dir, ".git"));
    return true;
  } catch (error) {
    const code = errnoCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw new Error(`cannot inspect ${dir}`, { cause: error });
  }
}

async function childFolders(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir, { withFileTypes: true }))
      .filter((e) => e.isDirectory() && !e.name.startsWith(".") && !SKIPPED.has(e.name))
      .map((e) => join(dir, e.name))
      .toSorted();
  } catch (error) {
    const code = errnoCode(error);
    if (code === "ENOENT" || code === "ENOTDIR" || code === "EACCES" || code === "EPERM") return [];
    throw new Error(`cannot list ${dir}`, { cause: error });
  }
}

/** Checkouts in each workspace, breadth first, down to CHECKOUT_SEARCH_DEPTH. */
export async function listCheckouts(workspaces: readonly string[]): Promise<string[]> {
  const found: string[] = [];
  let visited = 0;
  for (const workspace of workspaces) {
    let level = [workspace];
    for (let depth = 0; depth <= CHECKOUT_SEARCH_DEPTH && level.length > 0; depth++) {
      const next: string[] = [];
      for (const dir of level) {
        if (++visited > MAX_VISITED) return found;
        if (await isCheckout(dir)) {
          found.push(dir);
          continue;
        }
        if (depth < CHECKOUT_SEARCH_DEPTH) next.push(...(await childFolders(dir)));
      }
      level = next;
    }
  }
  return found;
}

async function originOf(dir: string): Promise<string | null> {
  const result = await git(dir, ["remote", "get-url", "origin"], { allowFailure: true });
  return result.code === 0 ? result.stdout.trim() : null;
}

/** Comparable form of a remote URL: no trailing slash or `.git`. */
export function normalizeRemote(url: string): string {
  return url
    .trim()
    .replace(/\/+$/, "")
    .replace(/\.git$/, "");
}

export function unsafeRepositoryUrl(url: string): boolean {
  return url.trim() === "" || url.startsWith("-") || /[\0\n\r]/.test(url);
}

/** A repository given as a bare name (no scheme, host or path) is resolved by checkout folder name. */
function isBareName(repository: string): boolean {
  return /^[A-Za-z0-9._-]+$/.test(repository) && !repository.startsWith(".");
}

export interface ResolvedCheckout {
  path: string;
  /** The origin URL Git uses for fetches and pushes. */
  url: string;
  cloned: boolean;
}

/** Folder under data/repos/ for a clone of `url`: readable name plus a stable hash. */
export function cloneFolder(reposDir: string, url: string): string {
  const name = basename(normalizeRemote(url)).replace(/[^A-Za-z0-9._-]/g, "_") || "repository";
  const hash = createHash("sha256").update(normalizeRemote(url)).digest("hex").slice(0, 10);
  return join(reposDir, `${name}-${hash}`);
}

interface ScannedCheckout {
  path: string;
  origin: string | null;
}

const scans = new Map<string, Promise<ScannedCheckout[]>>();
let scanCount = 0;

async function scan(workspaces: readonly string[]): Promise<ScannedCheckout[]> {
  scanCount++;
  const found: ScannedCheckout[] = [];
  for (const path of await listCheckouts(workspaces)) found.push({ path, origin: await originOf(path) });
  return found;
}

/** The cached scan of `workspaces`, or a fresh one; concurrent callers share one scan, a failed scan is not kept. */
function scanned(workspaces: readonly string[], fresh: boolean): Promise<ScannedCheckout[]> {
  const key = JSON.stringify(workspaces);
  const cached = scans.get(key);
  if (cached && !fresh) return cached;
  const next = scan(workspaces);
  scans.set(key, next);
  next.catch(() => {
    if (scans.get(key) === next) scans.delete(key);
  });
  return next;
}

/** Forget every cached scan, for example after `worker.workspaces` changed (SIGHUP). */
export function clearCheckoutCache(): void {
  scans.clear();
}

/** Scans run so far in this process (tests observe the cache through it). */
export function checkoutScans(): number {
  return scanCount;
}

function matchCheckout(checkouts: readonly ScannedCheckout[], repository: string): ScannedCheckout | null {
  const wanted = normalizeRemote(repository);
  const byOrigin = checkouts.find((c) => c.origin !== null && normalizeRemote(c.origin) === wanted);
  if (byOrigin) return byOrigin;
  if (!isBareName(repository)) return null;
  return checkouts.find((c) => c.origin !== null && basename(c.path) === repository) ?? null;
}

/** A cached match is used only while the folder is still a checkout with the origin seen at scan time. */
async function stillValid(checkout: ScannedCheckout): Promise<boolean> {
  return checkout.origin !== null && (await isCheckout(checkout.path)) && (await originOf(checkout.path)) === checkout.origin;
}

async function findCheckout(repository: string, workspaces: readonly string[]): Promise<ResolvedCheckout | null> {
  const cached = matchCheckout(await scanned(workspaces, false), repository);
  if (cached?.origin && (await stillValid(cached))) return { path: cached.path, url: cached.origin, cloned: false };
  const rescanned = matchCheckout(await scanned(workspaces, true), repository);
  return rescanned?.origin ? { path: rescanned.path, url: rescanned.origin, cloned: false } : null;
}

/**
 * The checkout for `repository`: a checkout in the workspaces whose origin matches, else the clone in
 * data/repos/ (cloned on first use). A bare name matches a workspace checkout of that folder name.
 * Throws GitError when cloning fails; callers classify access errors (NO_ACCESS).
 */
export async function resolveCheckout(repository: string, workspaces: readonly string[], reposDir: string): Promise<ResolvedCheckout> {
  if (unsafeRepositoryUrl(repository)) throw new Error(`unsafe repository URL ${JSON.stringify(repository)}`);
  const found = await findCheckout(repository, workspaces);
  if (found) return found;
  const target = cloneFolder(reposDir, repository);
  // Concurrent attempts of a new repository must not clone into the same folder, nor use a clone still in progress.
  return withCheckoutLock(target, async () => {
    if (await isCheckout(target)) return { path: target, url: (await originOf(target)) ?? repository, cloned: true };
    await mkdir(reposDir, { recursive: true, mode: 0o700 });
    const cloned = await git(reposDir, ["clone", "--quiet", "--no-checkout", "--", repository, target], { allowFailure: true, timeoutMs: 600_000 });
    if (cloned.code !== 0) throw new GitError(["clone", repository], cloned.code, cloned.stderr);
    return { path: target, url: repository, cloned: true };
  });
}

const locks = new Map<string, Promise<void>>();

/** Serialize operations that write one checkout (fetch, worktrees, merges, pushes) inside this process. */
export async function withCheckoutLock<T>(checkout: string, work: () => Promise<T>): Promise<T> {
  const previous = locks.get(checkout) ?? Promise.resolve();
  const run = previous.then(work);
  const settled = run.then(
    () => undefined,
    () => undefined,
  );
  locks.set(checkout, settled);
  try {
    return await run;
  } finally {
    if (locks.get(checkout) === settled) locks.delete(checkout);
  }
}
