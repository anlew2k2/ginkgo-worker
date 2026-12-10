// Provider adapters by name, and the startup / reload probe of which ones are usable on this machine (W5).
import type { ProviderName } from "../../config/settings.ts";
import { createAntigravityAdapter } from "./antigravity.ts";
import { createClaudeAdapter } from "./claude.ts";
import { createCodexAdapter } from "./codex.ts";
import { createCursorAdapter } from "./cursor.ts";
import { createFixtureAdapter } from "./fixture.ts";
import type { ProviderAdapter } from "./types.ts";

export function createAdapter(name: ProviderName, env: Record<string, string | undefined> = process.env): ProviderAdapter {
  switch (name) {
    case "claude":
      return createClaudeAdapter(env);
    case "codex":
      return createCodexAdapter(env);
    case "antigravity":
      return createAntigravityAdapter(env);
    case "cursor":
      return createCursorAdapter(env);
    case "fixture":
      return createFixtureAdapter(env);
  }
  throw new Error(`unknown provider ${String(name)}`);
}

export interface ProbedProvider {
  adapter: ProviderAdapter;
  version: string;
}

export interface ProbeReport {
  usable: ProbedProvider[];
  unusable: { name: string; reason: string }[];
}

/** Probe providers in order; the usable ones keep the configured order. */
export async function probeProviders(names: readonly ProviderName[], make: (name: ProviderName) => ProviderAdapter): Promise<ProbeReport> {
  const report: ProbeReport = { usable: [], unusable: [] };
  for (const name of names) {
    const adapter = make(name);
    try {
      report.usable.push({ adapter, version: await adapter.probe() });
    } catch (error) {
      const cause = error instanceof Error && error.cause instanceof Error ? `: ${error.cause.message}` : "";
      report.unusable.push({ name, reason: `${error instanceof Error ? error.message : String(error)}${cause}`.slice(0, 300) });
    }
  }
  return report;
}
