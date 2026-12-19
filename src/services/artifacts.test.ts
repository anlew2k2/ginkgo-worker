import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkArtifacts } from "./artifacts.ts";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

let base: string;
let run: string;
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "ginkgo-art-"));
  run = join(base, "run");
  await mkdir(join(run, "docs"), { recursive: true });
  await writeFile(join(run, "docs", "spec.md"), "spec v2\n");
  await writeFile(join(base, "outside.md"), "outside\n");
});
afterEach(() => rm(base, { recursive: true, force: true }));

describe("checkArtifacts (R-5)", () => {
  it("reports missing and changed files, and accepts a file with any of its listed checksums", async () => {
    const problems = await checkArtifacts(run, [
      { path: "docs/spec.md", sha256: sha("spec v2\n") },
      { path: join(run, "docs", "spec.md"), sha256: sha("spec v1\n") },
      { path: "docs/gone.md", sha256: sha("x") },
      { path: "docs", sha256: sha("x") },
      { path: "docs/spec.md", sha256: sha("spec v1\n") },
    ]);
    expect(problems).toEqual([
      { path: join(run, "docs", "spec.md"), problem: "changed" },
      { path: "docs/gone.md", problem: "missing" },
      { path: "docs", problem: "not a regular file" },
    ]);
  });

  it("skips paths outside the run folder, also through a symlink, and files over the size cap", async () => {
    await symlink(join(base, "outside.md"), join(run, "link.md"));
    expect(
      await checkArtifacts(run, [
        { path: "../outside.md", sha256: sha("nope") },
        { path: join(base, "outside.md"), sha256: sha("nope") },
        { path: "link.md", sha256: sha("nope") },
      ]),
    ).toEqual([]);
    expect(await checkArtifacts(run, [{ path: "docs/spec.md", sha256: sha("other") }], 3)).toEqual([]);
  });
});
