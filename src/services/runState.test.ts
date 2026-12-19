import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Claim } from "./ginkgo-client/decode.ts";
import { addRunState, completedWorkKeys, earlierWorkKeys, readRunState, RUN_STATE_FILE, startRunState } from "./runState.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ginkgo-state-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const claim = (refs: string[], step: Partial<Claim["step"]> = {}) =>
  ({ inputs: refs.map((ref) => ({ name: `${ref}.md`, ref })), step: { step_id: "build.write", stage_id: "build", type: "task", ...step } }) as unknown as Claim;

describe("run state (R-5)", () => {
  it("names earlier work from the claim's inputs and the work a step completed", () => {
    expect(earlierWorkKeys(claim(["task", "stages/intake", "plan", "deps/build.api", "attempts"]))).toEqual(["stage:intake", "plan:build", "step:build.api"]);
    expect(completedWorkKeys(claim([]), { outcome: "DONE" })).toEqual(["step:build.write"]);
    expect(completedWorkKeys(claim([], { type: "plan", step_id: "build.plan" }), { outcome: "DONE" })).toEqual(["step:build.plan", "plan:build"]);
    expect(completedWorkKeys(claim([], { type: "synthesis", step_id: "build.synthesis" }), { outcome: "DONE", stage_result: "PASS" })).toEqual([
      "step:build.synthesis",
      "stage:build",
    ]);
    expect(completedWorkKeys(claim([], { type: "synthesis" }), { outcome: "DONE", nodes: [] })).toEqual(["step:build.write"]);
    expect(completedWorkKeys(claim([]), { outcome: "NEEDS_HUMAN" })).toEqual([]);
  });

  it("keeps the keys in the folder and reads an unreadable record as none", async () => {
    expect(await readRunState(dir)).toBeNull();
    await startRunState(dir);
    expect(await readRunState(dir)).toEqual(new Set());
    await addRunState(dir, ["step:a", "stage:x"]);
    await addRunState(dir, ["step:a"]);
    expect(await readRunState(dir)).toEqual(new Set(["step:a", "stage:x"]));
    await mkdir(join(dir, ".ginkgo"), { recursive: true });
    await writeFile(join(dir, RUN_STATE_FILE), "{broken");
    expect(await readRunState(dir)).toBeNull();
  });

  it("starts no record in a folder that has none, so a folder from before the record keeps none", async () => {
    await addRunState(dir, ["step:a"]);
    expect(await readRunState(dir)).toBeNull();
    await mkdir(join(dir, ".ginkgo"), { recursive: true });
    await writeFile(join(dir, RUN_STATE_FILE), "{broken");
    await addRunState(dir, ["step:a"]);
    expect(await readRunState(dir)).toBeNull();
  });
});
