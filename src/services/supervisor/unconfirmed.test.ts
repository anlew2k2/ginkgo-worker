// Review 6: a group whose exit cannot be confirmed keeps its journal entry, so the next start stops it.
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runSupervised } from "./supervisor.ts";

vi.mock("./groupControl.ts", async (original) => {
  const real = await original<typeof import("./groupControl.ts")>();
  return { ...real, stopGroup: async (pgid: number, options: { graceMs: number }) => (await real.stopGroup(pgid, options), "UNCONFIRMED" as const) };
});

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ginkgo-unconf-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

describe("unconfirmed group exit", () => {
  it("keeps the journal entry when the group's exit is not confirmed", async () => {
    const journal = join(dir, "journal");
    const capture = await runSupervised(
      { key: "a1", label: "test", executable: "/bin/sh", args: ["-c", "sleep 1000"], cwd: dir, env: { PATH: process.env.PATH ?? "/bin" }, timeoutMs: 200 },
      { journalDir: journal, graceMs: 200, stdoutCap: 1024, stderrCap: 1024 },
    );
    expect(capture.groupExit).toBe("UNCONFIRMED");
    expect(await readdir(journal)).toEqual(["a1.json"]);
  });
});
