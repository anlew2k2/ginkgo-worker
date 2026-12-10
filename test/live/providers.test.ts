// Provider smoke test (Phase 3 exit): one tiny prompt per installed provider through the real adapter, the
// supervisor and the result.md protocol. Runs only with GINKGO_LIVE_PROVIDERS=1 (`pnpm test:providers`);
// GINKGO_LIVE_ONLY=claude,codex limits the providers tried.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolvePaths } from "../../src/config/paths.ts";
import type { ProviderName } from "../../src/config/settings.ts";
import { parseResultMarkdown } from "../../src/domain/result.ts";
import { readIfExists } from "../../src/lib/files.ts";
import { createLogger } from "../../src/lib/log.ts";
import { createAdapter } from "../../src/services/providers/registry.ts";
import { DEFAULT_TIMINGS } from "../../src/usecases/context.ts";
import { runProviders } from "../../src/usecases/providerRun.ts";

const LIVE = process.env.GINKGO_LIVE_PROVIDERS === "1";
const ALL: ProviderName[] = ["claude", "codex", "antigravity", "cursor"];
const ONLY = (process.env.GINKGO_LIVE_ONLY ?? "").split(",").filter(Boolean);
const SELECTED = ONLY.length > 0 ? ALL.filter((p) => ONLY.includes(p)) : ALL;

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "ginkgo-live-"));
});
afterAll(() => rm(dir, { recursive: true, force: true }));

describe.skipIf(!LIVE)("live providers", () => {
  for (const name of SELECTED) {
    it(`${name} answers a trivial prompt with a valid result.md`, async () => {
      const adapter = createAdapter(name);
      const version = await adapter.probe().catch(() => null);
      if (version === null) {
        console.log(`${name}: not installed, skipped`);
        return;
      }
      const attemptDir = join(dir, name);
      const scratch = join(attemptDir, "scratch");
      await mkdir(scratch, { recursive: true });
      const result = join(attemptDir, "result.md");
      const prompt = join(attemptDir, "prompt.md");
      await writeFile(
        prompt,
        `Create the file ${result} with exactly this content and nothing else, then stop:\n\n# Smoke\n\nok\n\n\`\`\`json\n{"outcome": "DONE"}\n\`\`\`\n`,
      );
      const started = Date.now();
      const run = await runProviders(
        { paths: resolvePaths({ GINKGO_HOME: join(dir, "home") }), timings: DEFAULT_TIMINGS, log: createLogger("warn") },
        {
          attemptId: "0193f000-0000-7000-8000-000000001111",
          providers: [adapter],
          launch: { promptPath: prompt, attemptDir, workdir: attemptDir, scratchDir: scratch, readableDirs: [] },
          resultPath: result,
          deadline: Date.now() + 300_000,
          signal: new AbortController().signal,
          resetTo: null,
        },
      );
      const text = await readIfExists(result);
      console.log(`${name} ${version}: ${Date.now() - started} ms, usage ${JSON.stringify(run.usage)}`);
      expect(text).not.toBeNull();
      expect(parseResultMarkdown(text ?? "").decision).toEqual({ outcome: "DONE" });
    });
  }
});
