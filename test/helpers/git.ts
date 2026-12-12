// Real local Git fixtures: a bare origin and a seed clone that plays "someone else" pushing to it.
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export function sh(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

export interface GitFixture {
  root: string;
  origin: string;
  seed: string;
  /** Initial commit on main. */
  base: string;
  cleanup(): Promise<void>;
}

export async function createOrigin(): Promise<GitFixture> {
  const root = await mkdtemp(join(tmpdir(), "ginkgo-git-"));
  const origin = join(root, "origin.git");
  const seed = join(root, "seed");
  sh(root, ["init", "--quiet", "--bare", "-b", "main", origin]);
  sh(root, ["clone", "--quiet", origin, seed]);
  await writeFile(join(seed, "README.md"), "# app\n");
  await writeFile(join(seed, "shared.txt"), "line 1\nline 2\nline 3\n");
  // Unique per fixture, so two origins created in the same second never share their initial commit.
  await writeFile(join(seed, ".origin-id"), `${root}\n`);
  sh(seed, ["add", "-A"]);
  sh(seed, ["commit", "--quiet", "-m", "initial"]);
  sh(seed, ["push", "--quiet", "origin", "HEAD:main"]);
  return { root, origin, seed, base: sh(seed, ["rev-parse", "HEAD"]), cleanup: () => rm(root, { recursive: true, force: true }) };
}

/** Commit `files` on top of `from` in the seed clone and push the result to `branch` on origin. */
export async function pushCommit(fx: GitFixture, from: string, branch: string, files: Record<string, string>, message = "change"): Promise<string> {
  sh(fx.seed, ["checkout", "--quiet", "--detach", from]);
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(fx.seed, path)), { recursive: true });
    await writeFile(join(fx.seed, path), content);
  }
  sh(fx.seed, ["add", "-A"]);
  sh(fx.seed, ["commit", "--quiet", "-m", message]);
  const head = sh(fx.seed, ["rev-parse", "HEAD"]);
  sh(fx.seed, ["push", "--quiet", "--force", "origin", `${head}:refs/heads/${branch}`]);
  return head;
}

export function remoteHead(fx: GitFixture, branch: string): string | null {
  const out = sh(fx.root, ["ls-remote", "--heads", fx.origin, `refs/heads/${branch}`]);
  return out === "" ? null : (out.split("\t")[0] ?? null);
}
