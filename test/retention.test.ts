// Retention of local data (K26, NG10): attempt directories by age; run folders by their run's status on the server.
import { mkdir, readdir, utimes } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolvePaths } from "../src/config/paths.ts";
import { silentLogger } from "../src/lib/log.ts";
import { TransportError } from "../src/services/ginkgo-client/api.ts";
import type { RunStatuses } from "../src/services/ginkgo-client/decode.ts";
import type { WorkerContext } from "../src/usecases/context.ts";
import { pruneLocalData, runFolderExpired } from "../src/usecases/retention.ts";
import { tempHome, type TempHome } from "./helpers/home.ts";

const DAY = 24 * 3600 * 1000;
const NOW = Date.parse("2026-12-13T12:00:00Z");
const run = (n: number) => `0193f000-0000-7000-8000-${String(n).padStart(12, "0")}`;

let home: TempHome;
beforeEach(async () => {
  home = await tempHome();
});
afterEach(() => home.cleanup());

async function folder(dir: string, name: string, ageDays: number): Promise<void> {
  await mkdir(join(dir, name), { recursive: true });
  const at = new Date(NOW - ageDays * DAY);
  await utimes(join(dir, name), at, at);
}

describe("runFolderExpired", () => {
  const old = { mtimeMs: NOW - 40 * DAY };
  it("keeps a run that is not finished, however old its folder", () => {
    expect(runFolderExpired(old, { run_id: run(1), status: "WAITING_FOR_HITL", finished_at: null }, NOW)).toBe(false);
    expect(runFolderExpired(old, { run_id: run(1), status: "RUNNING", finished_at: null }, NOW)).toBe(false);
  });

  it("deletes a finished run 7 days after finished_at", () => {
    const finished = (days: number) => ({ run_id: run(1), status: "DONE" as const, finished_at: new Date(NOW - days * DAY).toISOString() });
    expect(runFolderExpired({ mtimeMs: NOW }, finished(8), NOW)).toBe(true);
    expect(runFolderExpired(old, finished(6), NOW)).toBe(false);
  });

  it("keeps a run the server does not report until its folder is untouched for 30 days", () => {
    expect(runFolderExpired({ mtimeMs: NOW - 29 * DAY }, undefined, NOW)).toBe(false);
    expect(runFolderExpired({ mtimeMs: NOW - 31 * DAY }, undefined, NOW)).toBe(true);
  });
});

describe("pruneLocalData", () => {
  it("prunes old attempts and the folders of runs finished more than 7 days ago, asking the server once", async () => {
    const paths = resolvePaths({ GINKGO_HOME: home.dir });
    await folder(paths.attempts, "old-attempt", 15);
    await folder(paths.attempts, "fresh-attempt", 1);
    await folder(paths.runs, run(1), 9); // DONE 8 days ago → deleted
    await folder(paths.runs, run(2), 40); // waiting for the user → kept
    await folder(paths.runs, run(3), 31); // unknown, untouched 31 days → deleted
    await folder(paths.runs, run(4), 2); // unknown, recent → kept
    const asked: string[][] = [];
    const api = {
      runStatuses: async (ids: readonly string[]): Promise<RunStatuses> => {
        asked.push(ids.toSorted());
        return {
          runs: [
            { run_id: run(1), status: "DONE", finished_at: new Date(NOW - 8 * DAY).toISOString() },
            { run_id: run(2), status: "WAITING_FOR_HITL", finished_at: null },
          ],
        };
      },
    };
    await pruneLocalData({ api, paths, log: silentLogger } as unknown as WorkerContext, NOW);
    expect(asked).toEqual([[run(1), run(2), run(3), run(4)]]);
    expect(await readdir(paths.attempts)).toEqual(["fresh-attempt"]);
    expect((await readdir(paths.runs)).toSorted()).toEqual([run(2), run(4)]);
  });

  it("keeps every run folder when the server cannot answer", async () => {
    const paths = resolvePaths({ GINKGO_HOME: home.dir });
    await folder(paths.runs, run(1), 60);
    const api = {
      runStatuses: async (): Promise<RunStatuses> => {
        throw new TransportError("down");
      },
    };
    await pruneLocalData({ api, paths, log: silentLogger } as unknown as WorkerContext, NOW);
    expect(await readdir(paths.runs)).toEqual([run(1)]);
  });
});
