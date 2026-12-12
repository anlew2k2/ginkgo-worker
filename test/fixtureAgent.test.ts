// Review 11: the fixture agent never writes outside its working directory (the run folder).
import { spawnSync } from "node:child_process";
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

async function runFixture(entry: string) {
  const work = join(dir, "run");
  const inputs = join(dir, "inputs");
  await mkdir(work, { recursive: true });
  await mkdir(inputs, { recursive: true });
  await writeFile(join(inputs, "task.md"), `T\n\n\`\`\`ginkgo-fixture\nsteps:\n  s.work:\n    - ${entry}\n\`\`\`\n`);
  const info = { step_id: "s.work", stage_id: "s", type: "task", workdir: work, result_path: join(dir, "result.md"), inputs_dir: inputs };
  return spawnSync(process.execPath, [MAIN, JSON.stringify(info)], { cwd: work, encoding: "utf8" });
}

describe("fixture agent", () => {
  it("refuses paths that leave the run folder", async () => {
    const result = await runFixture('files: {"../escaped.txt": x}');
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("leaves the run folder");
    expect(await readFile(join(dir, "escaped.txt"), "utf8").catch(() => "absent")).toBe("absent");
  });

  it("writes files inside the run folder", async () => {
    const result = await runFixture('files: {"src/a.txt": a}');
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(await readFile(join(dir, "run", "src", "a.txt"), "utf8")).toBe("a");
  });

  it("reports FAILED when a required file is missing, and exits 69 when unavailable", async () => {
    expect((await runFixture("requires: [gone.txt]")).status).toBe(0);
    expect(await readFile(join(dir, "result.md"), "utf8")).toContain('"outcome": "FAILED"');
    expect((await runFixture("fail: UNAVAILABLE")).status).toBe(69);
  });
});
