// A temporary GINKGO_HOME with a settings.yaml (mode 0600). Tests never touch the real ~/.ginkgo.
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";

export interface TempHome {
  dir: string;
  settings: string;
  cleanup(): Promise<void>;
}

export async function tempHome(): Promise<TempHome> {
  const dir = await mkdtemp(join(tmpdir(), "ginkgo-home-"));
  return { dir, settings: join(dir, "settings.yaml"), cleanup: () => rm(dir, { recursive: true, force: true }) };
}

export interface SettingsInput {
  url: string;
  token: string;
  providers: string[];
  workspaces?: string[];
  maxAgents?: number;
  name?: string;
  mode?: string;
}

export async function writeSettings(home: TempHome, input: SettingsInput, mode = 0o600): Promise<void> {
  const doc = {
    server: { url: input.url },
    worker: {
      token: input.token,
      name: input.name ?? "test-worker",
      workspaces: input.workspaces ?? [],
      ...(input.maxAgents === undefined ? {} : { max_agents: input.maxAgents }),
      providers: input.providers,
      mode: input.mode ?? "share",
    },
  };
  await writeFile(home.settings, stringify(doc), { mode });
  await chmod(home.settings, mode);
}
