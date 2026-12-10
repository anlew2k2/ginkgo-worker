// Review 11: the fixture agent never writes outside its working directory.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const MAIN = fileURLToPath(new URL("../src/services/fixture/main.ts", import.meta.url));
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ginkgo-fixture-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

async function runFixture(files: Record<string, string>) {
  const work = join(dir, "wt");
  const inputs = join(dir, "inputs");
  await mkdir(work, { recursive: true });
  await mkdir(inputs, { recursive: true });
  execFileSync("git", ["init", "--quiet", work]);
  const commit = Object.entries(files)
    .map(([p, c]) => `          "${p}": "${c}"`)
    .join("\n");
  await writeFile(
    join(inputs, "task.md"),
    `T\n\n\`\`\`ginkgo-fixture\nsteps:\n  s.code:\n    - commit:\n        message: m\n        files:\n${commit}\n\`\`\`\n`,
  );
  const info = {
    step_id: "s.code",
    stage_id: "s",
    type: "task",
    writes_code: true,
    workdir: work,
    result_path: join(dir, "result.md"),
    inputs_dir: inputs,
    resolve_branch: null,
  };
  return spawnSync(process.execPath, [MAIN, JSON.stringify(info)], { cwd: work, encoding: "utf8" });
}

describe("fixture agent", () => {
  it("refuses commit paths that leave the worktree", async () => {
    const result = await runFixture({ "../escaped.txt": "x" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("leaves the worktree");
    expect(await readFile(join(dir, "escaped.txt"), "utf8").catch(() => "absent")).toBe("absent");
  });

  it("commits files inside the worktree", async () => {
    const result = await runFixture({ "src/a.txt": "a" });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(await readFile(join(dir, "wt", "src", "a.txt"), "utf8")).toBe("a");
  });
});
