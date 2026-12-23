import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { decodeSettings, loadSettings } from "./settings.ts";
import { SETTINGS_TEMPLATE_PATH, syncSettingsFromTemplate } from "./settingsTemplate.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ginkgo-settings-tpl-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

describe("settings template sync", () => {
  it("ships a valid templates/settings.yaml covering every settings field", async () => {
    const raw = await readFile(SETTINGS_TEMPLATE_PATH, "utf8");
    const parsed: unknown = parse(raw);
    expect(parsed).toEqual({
      server: { url: "http://localhost:3000" },
      worker: {
        token: "",
        name: "my-worker",
        workspaces: [],
        max_agents: 2,
        providers: ["claude", "codex"],
        mode: "personal",
      },
    });
    const obj = parsed as { server: { url: string }; worker: Record<string, unknown> };
    const decoded = decodeSettings({ ...obj, worker: { ...obj.worker, token: "gk_w_secret-token" } });
    expect(decoded.worker).toMatchObject({ name: "my-worker", workspaces: [], max_agents: 2, providers: ["claude", "codex"], mode: "personal" });
  });

  it("creates a missing settings.yaml and parent directories with mode 0600", async () => {
    const path = join(dir, "nested", "settings.yaml");
    const result = await syncSettingsFromTemplate(path);
    expect(result).toEqual({
      created: true,
      addedKeys: ["server.url", "worker.token", "worker.name", "worker.workspaces", "worker.max_agents", "worker.providers", "worker.mode"],
    });
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(await readFile(path, "utf8")).toBe(await readFile(SETTINGS_TEMPLATE_PATH, "utf8"));
  });

  it("fills only missing top-level and nested fields without overriding existing values, and is idempotent", async () => {
    const path = join(dir, "settings.yaml");
    const initial = [
      "# User header comment",
      "worker:",
      "  token: gk_w_custom-token # keep my token",
      "  name: custom-laptop",
      "  providers:",
      "    - antigravity",
      "",
    ].join("\n");
    await writeFile(path, initial, { mode: 0o600 });
    await chmod(path, 0o600);

    const first = await syncSettingsFromTemplate(path);
    expect(first.created).toBe(false);
    expect(first.addedKeys).toEqual(["server.url", "worker.workspaces", "worker.max_agents", "worker.mode"]);
    expect((await stat(path)).mode & 0o777).toBe(0o600);

    const textAfterFirst = await readFile(path, "utf8");
    expect(textAfterFirst).toContain("# User header comment");
    expect(textAfterFirst).toContain("gk_w_custom-token");

    const loaded = await loadSettings(path);
    expect(loaded).toEqual({
      server: { url: "http://localhost:3000" },
      worker: {
        token: "gk_w_custom-token",
        name: "custom-laptop",
        workspaces: [],
        max_agents: 2,
        providers: ["antigravity"],
        mode: "personal",
        env_unset: [],
        models: {},
      },
    });

    const second = await syncSettingsFromTemplate(path);
    expect(second).toEqual({ created: false, addedKeys: [] });
    expect(await readFile(path, "utf8")).toBe(textAfterFirst);
  });

  it("fills empty and comments-only files while preserving comments", async () => {
    const emptyPath = join(dir, "empty.yaml");
    await writeFile(emptyPath, "", { mode: 0o600 });
    await chmod(emptyPath, 0o600);
    const emptyRes = await syncSettingsFromTemplate(emptyPath);
    expect(emptyRes.created).toBe(false);
    expect(emptyRes.addedKeys).toHaveLength(7);
    expect(await readFile(emptyPath, "utf8")).toBe(await readFile(SETTINGS_TEMPLATE_PATH, "utf8"));

    const commentPath = join(dir, "comments.yaml");
    await writeFile(commentPath, "# keep me", { mode: 0o600 });
    await chmod(commentPath, 0o600);
    const commentRes = await syncSettingsFromTemplate(commentPath);
    expect(commentRes.created).toBe(false);
    expect(commentRes.addedKeys).toHaveLength(7);
    const content = await readFile(commentPath, "utf8");
    expect(content.startsWith("# keep me\n")).toBe(true);
    expect(parse(content)).toEqual(parse(await readFile(SETTINGS_TEMPLATE_PATH, "utf8")));
  });

  it("fills missing keys on flow-style YAML maps and stays valid for loadSettings", async () => {
    const path = join(dir, "flow.yaml");
    await writeFile(path, 'server: {url: "http://127.0.0.1:4000"}\nworker: {token: gk_w_secret-token, name: a, providers: [claude]}\n', { mode: 0o600 });
    await chmod(path, 0o600);

    const res = await syncSettingsFromTemplate(path);
    expect(res).toEqual({ created: false, addedKeys: ["worker.workspaces", "worker.max_agents", "worker.mode"] });

    const loaded = await loadSettings(path);
    expect(loaded).toEqual({
      server: { url: "http://127.0.0.1:4000" },
      worker: {
        token: "gk_w_secret-token",
        name: "a",
        workspaces: [],
        max_agents: 2,
        providers: ["claude"],
        mode: "personal",
        env_unset: [],
        models: {},
      },
    });
  });

  it("does not override existing empty arrays, empty strings, or null values", async () => {
    const path = join(dir, "nullish.yaml");
    await writeFile(path, 'server:\n  url: ""\nworker: null\n', { mode: 0o600 });
    await chmod(path, 0o600);

    const res = await syncSettingsFromTemplate(path);
    expect(res).toEqual({ created: false, addedKeys: [] });
    expect(parse(await readFile(path, "utf8"))).toEqual({ server: { url: "" }, worker: null });

    const emptyArrPath = join(dir, "arr.yaml");
    await writeFile(
      emptyArrPath,
      "server:\n  url: https://ginkgo.example\nworker:\n  token: gk_w_token-1\n  name: w\n  workspaces: []\n  max_agents: 1\n  providers: [codex]\n  mode: personal\n",
      { mode: 0o600 },
    );
    await chmod(emptyArrPath, 0o600);
    const arrRes = await syncSettingsFromTemplate(emptyArrPath);
    expect(arrRes).toEqual({ created: false, addedKeys: [] });
  });

  it("refuses a non-0600 file without modifying it or leaking the token", async () => {
    const path = join(dir, "bad-mode.yaml");
    const original = "worker:\n  token: gk_w_do-not-leak\n";
    await writeFile(path, original, { mode: 0o644 });
    await chmod(path, 0o644);

    const error = await syncSettingsFromTemplate(path).then(
      () => null,
      (e: unknown) => e,
    );
    expect(String(error)).toContain("mode 0600");
    expect(String(error)).not.toContain("gk_w_do-not-leak");
    expect(await readFile(path, "utf8")).toBe(original);
    expect((await stat(path)).mode & 0o777).toBe(0o644);
  });

  it("refuses invalid YAML syntax by position only without modifying the file or leaking the token", async () => {
    const path = join(dir, "broken.yaml");
    const original = 'server: {url: "http://x"}\nworker: {token: gk_w_leaky-secret-2, name: [unclosed\n';
    await writeFile(path, original, { mode: 0o600 });
    await chmod(path, 0o600);

    const error = await syncSettingsFromTemplate(path).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toMatch(/not valid YAML \(line \d+, column \d+\)/);
    expect(String(error)).not.toContain("gk_w_leaky-secret-2");
    expect(await readFile(path, "utf8")).toBe(original);
  });
});
