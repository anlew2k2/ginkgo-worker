// Shared pieces of the end-to-end loop tests: the sample workflow's stages and hash, fixture task text, fast
// timings, and running `start` against a fake server until the run finishes.
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { parse } from "yaml";
import { startCommand } from "../../src/cli/commands.ts";
import { resolvePaths } from "../../src/config/paths.ts";
import { decodeWorkflowIndex, workflowFileSet, workflowHash } from "../../src/domain/workflow.ts";
import { silentLogger, type Logger } from "../../src/lib/log.ts";
import { sleep } from "../../src/lib/time.ts";
import type { Timings } from "../../src/usecases/context.ts";
import type { FakeEngine, StageDef } from "./fakeEngine.ts";
import { WORKFLOWS_DIR } from "./fakeServer.ts";
import type { TempHome } from "./home.ts";

export const STAGES: StageDef[] = [
  {
    id: "intake",
    steps: [
      { id: "plan", type: "plan" },
      { id: "synthesis", type: "synthesis" },
    ],
  },
  {
    id: "build",
    steps: [
      { id: "plan", type: "plan" },
      { id: "synthesis", type: "synthesis", actions: ["review-diff"] },
    ],
  },
];

export const TIMINGS: Timings = {
  heartbeatMs: 100,
  leaseMs: 5_000,
  idleBackoffMs: [20, 50, 100],
  releaseRecheckMs: [50],
  retentionEveryMs: 3_600_000,
  settingsCheckMs: 3_600_000,
  retryDelaysMs: [20, 50],
  stopGraceMs: 500,
  captureBytes: 256 * 1024,
};

export async function sampleWorkflow(): Promise<{ slug: string; version: string; hash: string }> {
  const dir = join(WORKFLOWS_DIR, "sample", "v1.0.0");
  const index = decodeWorkflowIndex(parse(await readFile(join(dir, "index.yaml"), "utf8")));
  const files = new Map<string, Uint8Array>();
  for (const path of workflowFileSet(index)) files.set(path, await readFile(join(dir, path)));
  return { slug: "sample", version: "v1.0.0", hash: workflowHash(files) };
}

export function fixtureTask(script: string): string {
  return `Build the demo.\n\n\`\`\`ginkgo-fixture\n${script}\n\`\`\`\n`;
}

/** Start the worker with the fixture provider; returns stop (SIGTERM) and drain (SIGUSR2), each resolving to its exit code. */
export function startWorker(
  home: TempHome,
  options: { timings?: Partial<Timings>; log?: Logger } = {},
): { stop: () => Promise<number>; drain: () => Promise<number> } {
  const signals = new EventEmitter();
  const worker = startCommand({
    paths: resolvePaths({ GINKGO_HOME: home.dir }),
    log: options.log ?? silentLogger,
    out: () => undefined,
    env: { ...process.env, GINKGO_FIXTURE_AGENTS: "1" },
    workerVersion: "0.1.0-test",
    timings: { ...TIMINGS, ...options.timings },
    signals,
  });
  return {
    stop: () => {
      signals.emit("SIGTERM");
      return worker;
    },
    drain: () => {
      signals.emit("SIGUSR2");
      return worker;
    },
  };
}

export async function runUntilFinished(home: TempHome, engine: () => FakeEngine, whileRunning?: () => Promise<void>): Promise<void> {
  const worker = startWorker(home);
  const deadline = Date.now() + 60_000;
  while (engine().status === "RUNNING" && Date.now() < deadline) {
    if (whileRunning) await whileRunning();
    await sleep(50);
  }
  expect(await worker.stop()).toBe(0);
}
