import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hasLocalWork, openRunFolder } from "./runFolder.ts";

const OLD = "0193f000-0000-7000-8000-0000000000a1";
const NEW = "0193f000-0000-7000-8000-0000000000b2";
let runs: string;
beforeEach(async () => {
  runs = join(await mkdtemp(join(tmpdir(), "ginkgo-runs-")), "runs");
  await mkdir(runs, { recursive: true });
});
afterEach(() => rm(join(runs, ".."), { recursive: true, force: true }));

describe("run folder of a resumed run (API 3.5, R-8 AC2)", () => {
  it("takes over the predecessor's folder when this worker still has it", async () => {
    await mkdir(join(runs, OLD));
    await writeFile(join(runs, OLD, "draft.md"), "the work");
    const folder = await openRunFolder(runs, NEW, OLD);
    expect(folder).toEqual({ path: join(runs, NEW), created: false, takenOverFrom: OLD });
    expect(await readFile(join(runs, NEW, "draft.md"), "utf8")).toBe("the work");
    await expect(stat(join(runs, OLD))).rejects.toThrow(/ENOENT/);
  });

  it("creates an empty folder when the predecessor's is not here, and never replaces an existing one", async () => {
    expect(await openRunFolder(runs, NEW, OLD)).toEqual({ path: join(runs, NEW), created: true });
    await mkdir(join(runs, OLD));
    await writeFile(join(runs, OLD, "draft.md"), "old");
    expect(await openRunFolder(runs, NEW, OLD)).toEqual({ path: join(runs, NEW), created: false });
    expect(await stat(join(runs, OLD, "draft.md"))).toBeTruthy();
  });
});

describe("hasLocalWork (R-6)", () => {
  it("is true only when the folder holds something besides the worker's own record", async () => {
    expect(await hasLocalWork(runs, NEW)).toBe(false);
    await mkdir(join(runs, NEW, ".ginkgo"), { recursive: true });
    expect(await hasLocalWork(runs, NEW)).toBe(false);
    await writeFile(join(runs, NEW, "notes.md"), "x");
    expect(await hasLocalWork(runs, NEW)).toBe(true);
  });
});
