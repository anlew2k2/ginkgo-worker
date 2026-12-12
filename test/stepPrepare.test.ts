// Detecting a run that moved here from another worker (NG4, NG9): earlier work exists although the folder is new.
import { describe, expect, it } from "vitest";
import type { Claim } from "../src/services/ginkgo-client/decode.ts";
import { hasEarlierWork } from "../src/usecases/stepPrepare.ts";

const claimWith = (...refs: string[]) => ({ inputs: refs.map((ref) => ({ name: `${ref}.md`, ref })) }) as unknown as Claim;
const NONE_TRANSCRIPT = "# Transcript\n\n_None._\n";
const NONE_ATTEMPTS = "# Earlier attempts\n\n_None._\n";

describe("hasEarlierWork", () => {
  it("is false for the first step of a fresh run", () => {
    const contents = new Map([
      ["transcript", NONE_TRANSCRIPT],
      ["attempts", NONE_ATTEMPTS],
    ]);
    expect(hasEarlierWork(claimWith("task", "transcript", "attempts"), contents)).toBe(false);
  });

  it("is true with earlier stages, a plan or dependencies", () => {
    for (const ref of ["stages/intake", "plan", "deps/build.write"]) expect(hasEarlierWork(claimWith("task", ref), new Map())).toBe(true);
  });

  it("is true with a question in the transcript or an earlier attempt, even without other inputs", () => {
    const question = "# Transcript\n\n## Question #1 — intake.plan\n\nWhich one?\n\n### Answer\n\nThe first.\n";
    expect(hasEarlierWork(claimWith("task", "transcript", "attempts"), new Map([["transcript", question]]))).toBe(true);
    const attempt = "# Earlier attempts\n\n- Attempt 1 — NEEDS_HUMAN: -\n";
    expect(hasEarlierWork(claimWith("task", "transcript", "attempts"), new Map([["attempts", attempt]]))).toBe(true);
    const released = "# Earlier attempts\n\n- Attempt 1 — CANCELLED (released by user): -\n";
    expect(hasEarlierWork(claimWith("task", "transcript", "attempts"), new Map([["attempts", released]]))).toBe(true);
  });
});
