// The scripted fixture provider (D5), for tests only: enabled when GINKGO_FIXTURE_AGENTS=1. It runs as a
// supervised child process (src/services/fixture/main.ts) that follows the ```ginkgo-fixture block of the task
// and writes result.md exactly like a real agent, so every validation path runs. Exit code 69 (EX_UNAVAILABLE)
// plays a provider that cannot run on this machine.
import { extname } from "node:path";
import { fileURLToPath } from "node:url";
import { FIXTURE_UNAVAILABLE_EXIT } from "../fixture/script.ts";
import type { Capture } from "../supervisor/supervisor.ts";
import { abnormalExit, failure, providerEnv } from "./common.ts";
import type { LaunchInput, ProviderAdapter } from "./types.ts";

const MAIN = fileURLToPath(new URL(`../fixture/main${extname(fileURLToPath(import.meta.url))}`, import.meta.url));

export function fixtureEnabled(env: Record<string, string | undefined>): boolean {
  return env.GINKGO_FIXTURE_AGENTS === "1";
}

export function createFixtureAdapter(env: Record<string, string | undefined> = process.env): ProviderAdapter {
  return {
    name: "fixture",
    async probe() {
      if (!fixtureEnabled(env)) throw new Error("the fixture provider needs GINKGO_FIXTURE_AGENTS=1");
      return "1.0.0";
    },
    launch(input: LaunchInput) {
      if (!input.fixture) throw new Error("the fixture provider needs step information");
      return { executable: process.execPath, args: [MAIN, JSON.stringify(input.fixture)], cwd: input.workdir, env: providerEnv(env, input) };
    },
    parse(capture: Capture) {
      if (capture.exitCode === FIXTURE_UNAVAILABLE_EXIT) return { kind: "unavailable", detail: "the fixture provider is unavailable", usage: null };
      const abnormal = abnormalExit(capture);
      if (abnormal) return failure(abnormal, capture, null);
      return { kind: "ok", usage: { model: "fixture", input_tokens: 0, output_tokens: 0, cached_tokens: 0 }, sessionId: null };
    },
  };
}
