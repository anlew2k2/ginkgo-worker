import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolvePaths } from "./paths.ts";
import { changedRestartKeys, decodeSettings, fingerprint, loadSettings } from "./settings.ts";

const valid = {
  server: { url: "http://localhost:3000/" },
  worker: { token: "gk_w_secret-token", name: "mac", workspaces: ["~/work"], max_agents: 2, providers: ["claude", "codex"], mode: "personal" },
};

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ginkgo-settings-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

describe("settings", () => {
  it("decodes every key, expands ~ and trims the server URL", () => {
    const s = decodeSettings(valid);
    expect(s.server.url).toBe("http://localhost:3000");
    expect(s.worker.workspaces).toEqual([join(homedir(), "work")]);
    expect(s.worker).toMatchObject({ providers: ["claude", "codex"], mode: "personal" });
  });

  it("defaults mode to personal (R-18) and workspaces to none, and takes max_agents only from the file, without a cap", () => {
    const s = decodeSettings({ ...valid, worker: { token: "gk_w_secret-token", name: "mac", providers: ["claude"], max_agents: 3 } });
    expect(s.worker).toMatchObject({ mode: "personal", workspaces: [], max_agents: 3 });
    expect(decodeSettings({ ...valid, worker: { ...valid.worker, max_agents: 1 } }).worker.max_agents).toBe(1);
    expect(decodeSettings({ ...valid, worker: { ...valid.worker, max_agents: 8 } }).worker.max_agents).toBe(8);
  });

  it("takes worker.env_unset as a list of variable names, empty by default", () => {
    expect(decodeSettings(valid).worker.env_unset).toEqual([]);
    expect(decodeSettings({ ...valid, worker: { ...valid.worker, env_unset: ["GH_TOKEN", "GITHUB_TOKEN"] } }).worker.env_unset).toEqual([
      "GH_TOKEN",
      "GITHUB_TOKEN",
    ]);
    expect(() => decodeSettings({ ...valid, worker: { ...valid.worker, env_unset: ["GH TOKEN"] } })).toThrow("worker.env_unset[0]");
    expect(() => decodeSettings({ ...valid, worker: { ...valid.worker, env_unset: "GH_TOKEN" } })).toThrow("worker.env_unset");
  });

  it("takes worker.models as provider → model, empty by default", () => {
    expect(decodeSettings(valid).worker.models).toEqual({});
    expect(decodeSettings({ ...valid, worker: { ...valid.worker, models: { cursor: "auto", claude: "claude-sonnet-5-5" } } }).worker.models).toEqual({
      cursor: "auto",
      claude: "claude-sonnet-5-5",
    });
    expect(() => decodeSettings({ ...valid, worker: { ...valid.worker, models: { gpt: "x" } } })).toThrow("worker.models");
    expect(() => decodeSettings({ ...valid, worker: { ...valid.worker, models: { cursor: "--force" } } })).toThrow("worker.models.cursor");
    expect(() => decodeSettings({ ...valid, worker: { ...valid.worker, models: ["auto"] } })).toThrow("worker.models");
  });

  it.each([
    ["an unknown key", { ...valid, worker: { ...valid.worker, notify_command: "x" } }, "worker.notify_command"],
    ["no providers", { ...valid, worker: { ...valid.worker, providers: [] } }, "at least one provider"],
    ["an unknown provider", { ...valid, worker: { ...valid.worker, providers: ["gpt"] } }, "worker.providers[0]"],
    ["a URL without scheme", { ...valid, server: { url: "localhost:3000" } }, "server.url"],
    ["the removed concurrencies key", { ...valid, worker: { ...valid.worker, concurrencies: 1 } }, "use worker.max_agents"],
    [
      "a missing max_agents (settings.yaml is its only source)",
      { ...valid, worker: { token: "gk_w_secret-token", name: "mac", providers: ["claude"] } },
      "worker.max_agents",
    ],
    ["max_agents of 0", { ...valid, worker: { ...valid.worker, max_agents: 0 } }, "worker.max_agents"],
    ["a bad mode", { ...valid, worker: { ...valid.worker, mode: "team" } }, "worker.mode"],
  ])("rejects %s", (_name, value, message) => {
    expect(() => decodeSettings(value)).toThrow(message);
  });

  it("refuses a settings file that is not mode 0600, without printing the token", async () => {
    const path = join(dir, "settings.yaml");
    await writeFile(path, `server: {url: "http://x"}\nworker: {token: gk_w_secret-token, name: a, max_agents: 2, providers: [claude]}\n`);
    await chmod(path, 0o644);
    const error = await loadSettings(path).then(
      () => null,
      (e: unknown) => e,
    );
    expect(String(error)).toContain("mode 0600");
    expect(String(error)).not.toContain("gk_w_secret-token");
    await chmod(path, 0o600);
    expect((await loadSettings(path)).worker.name).toBe("a");
  });

  it("names the restart-only keys that changed", () => {
    const a = decodeSettings(valid);
    const b = decodeSettings({ ...valid, server: { url: "https://ginkgo.example" }, worker: { ...valid.worker, mode: "share" } });
    expect(changedRestartKeys(fingerprint(a), fingerprint(b))).toEqual(["server.url"]);
    const c = decodeSettings({ ...valid, worker: { ...valid.worker, token: "gk_w_other-token" } });
    expect(changedRestartKeys(fingerprint(a), fingerprint(c))).toEqual(["worker.token"]);
    expect(JSON.stringify(fingerprint(a))).not.toContain("gk_w_secret-token");
  });

  it("resolves GINKGO_HOME and its layout", () => {
    const paths = resolvePaths({ GINKGO_HOME: "/tmp/gk" });
    expect(paths).toMatchObject({
      settings: "/tmp/gk/settings.yaml",
      pid: "/tmp/gk/worker.pid",
      workflows: "/tmp/gk/data/workflows",
      runs: "/tmp/gk/data/runs",
      attempts: "/tmp/gk/data/attempts",
    });
    expect(resolvePaths({}).home).toBe(join(homedir(), ".ginkgo"));
  });
});

describe("settings errors (review 7)", () => {
  it("reports a YAML syntax error by position only, never echoing the token", async () => {
    const path = join(dir, "settings.yaml");
    await writeFile(path, 'server: {url: "http://x"}\nworker: {token: gk_w_leaky-secret-1, name: [unclosed\n', { mode: 0o600 });
    await chmod(path, 0o600);
    const error = await loadSettings(path).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toMatch(/not valid YAML \(line \d+, column \d+\)/);
    const chain: string[] = [];
    for (let e: unknown = error; e instanceof Error; e = e.cause) chain.push(`${e.message} ${e.stack ?? ""}`);
    expect(chain.join("\n")).not.toContain("gk_w_leaky-secret-1");
  });
});
