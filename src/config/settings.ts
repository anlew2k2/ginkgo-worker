// settings.yaml (W3, W4, X1): the only machine-local configuration. The file must have mode 0600 because it
// holds the worker token; `start` and `apply` refuse it otherwise. Unknown keys are errors.
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { parse, YAMLError } from "yaml";
import { asArray, asInt, asOneOf, asRecord, asString, DecodeError, onlyKeys } from "../lib/decode.ts";
import { expandHome } from "./paths.ts";

export const PROVIDER_NAMES = ["claude", "codex", "antigravity", "cursor", "fixture"] as const;
export type ProviderName = (typeof PROVIDER_NAMES)[number];

export interface Settings {
  server: { url: string };
  worker: {
    token: string;
    name: string;
    /** Folders the agent may read (NG5); it writes only in the run folder and its attempt directory. */
    workspaces: string[];
    /**
     * NG8: agents run at once, each on a different run (a run still runs one step at a time). settings.yaml is the
     * only source: the key is required, at least 1, and neither the worker nor the server caps it.
     */
    max_agents: number;
    providers: ProviderName[];
    /** Runs this worker may take besides those it holds: its own user's tasks only (`personal`, the default) or any user's (`share`). */
    mode: "personal" | "share";
    /**
     * Environment variables removed from every provider's environment, for example `GH_TOKEN`, which would otherwise
     * override the GitHub CLI account the agent should use. Empty by default.
     */
    env_unset: string[];
    /** Model passed to each named provider (`--model`); a provider not listed uses its own default. Empty by default. */
    models: Partial<Record<ProviderName, string>>;
  };
}

/** Keys that need a restart; `apply` refuses to change them (W6 as amended by X1). */
export const RESTART_KEYS = ["server.url", "worker.token"] as const;

export class SettingsError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "SettingsError";
  }
}

export function decodeSettings(value: unknown): Settings {
  const root = asRecord(value, "settings");
  onlyKeys(root, "settings", ["server", "worker"]);
  const server = asRecord(root.server, "server");
  onlyKeys(server, "server", ["url"]);
  const worker = asRecord(root.worker, "worker");
  if ("concurrencies" in worker) throw new DecodeError("worker.concurrencies", "is no longer supported; use worker.max_agents (NG8)");
  onlyKeys(worker, "worker", ["token", "name", "workspaces", "max_agents", "providers", "mode", "env_unset", "models"]);
  const url = asString(server.url, "server.url", { pattern: /^https?:\/\/[^\s/]+(\/\S*)?$/ }).replace(/\/+$/, "");
  const providers = asArray(worker.providers, "worker.providers").map((p, i) => asOneOf(p, `worker.providers[${i}]`, PROVIDER_NAMES));
  if (providers.length === 0) throw new DecodeError("worker.providers", "must list at least one provider");
  if (new Set(providers).size !== providers.length) throw new DecodeError("worker.providers", "must not repeat a provider");
  return {
    server: { url },
    worker: {
      token: asString(worker.token, "worker.token", { min: 8, pattern: /^\S+$/ }),
      name: asString(worker.name, "worker.name", { min: 1, max: 128 }),
      workspaces: (worker.workspaces === undefined ? [] : asArray(worker.workspaces, "worker.workspaces")).map((w, i) =>
        resolve(expandHome(asString(w, `worker.workspaces[${i}]`, { min: 1 }))),
      ),
      max_agents: asInt(worker.max_agents, "worker.max_agents", { min: 1 }),
      providers,
      mode: worker.mode === undefined ? "personal" : asOneOf(worker.mode, "worker.mode", ["personal", "share"] as const),
      env_unset: (worker.env_unset === undefined ? [] : asArray(worker.env_unset, "worker.env_unset")).map((name, i) =>
        asString(name, `worker.env_unset[${i}]`, { pattern: /^[A-Za-z_][A-Za-z0-9_]*$/ }),
      ),
      models: decodeModels(worker.models),
    },
  };
}

function decodeModels(value: unknown): Partial<Record<ProviderName, string>> {
  if (value === undefined) return {};
  const map = asRecord(value, "worker.models");
  const models: Partial<Record<ProviderName, string>> = {};
  for (const [key, model] of Object.entries(map)) {
    const provider = asOneOf(key, `worker.models key ${JSON.stringify(key)}`, PROVIDER_NAMES);
    models[provider] = asString(model, `worker.models.${provider}`, { min: 1, max: 128, pattern: /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/ });
  }
  return models;
}

export function yamlPosition(error: unknown): string {
  const pos = error instanceof YAMLError ? error.linePos?.[0] : undefined;
  return pos ? ` (line ${pos.line}, column ${pos.col})` : "";
}

export function assertSettingsMode(path: string, mode: number): void {
  if (mode !== 0o600) {
    throw new SettingsError(`${path} must have mode 0600 (it holds the worker token), but has ${mode.toString(8).padStart(4, "0")}; run: chmod 600 ${path}`);
  }
}

/** Read and validate settings.yaml; refuses a file whose mode is not 0600. Never includes the token in errors. */
export async function loadSettings(path: string): Promise<Settings> {
  let mode: number;
  try {
    mode = (await stat(path)).mode & 0o777;
  } catch (error) {
    throw new SettingsError(`cannot read ${path}`, { cause: error });
  }
  assertSettingsMode(path, mode);
  let value: unknown;
  const text = await readFile(path, "utf8").catch((error: unknown) => {
    throw new SettingsError(`cannot read ${path}`, { cause: error });
  });
  try {
    value = parse(text);
  } catch (error) {
    // The parser's message quotes the offending source line, which may hold the token: keep only the position.
    throw new SettingsError(`${path} is not valid YAML${yamlPosition(error)}`);
  }
  try {
    return decodeSettings(value);
  } catch (error) {
    if (error instanceof DecodeError) throw new SettingsError(`${path}: ${error.message}`);
    throw error;
  }
}

export interface Fingerprint {
  "server.url": string;
  /** sha256 of the token; the token itself is never written. */
  "worker.token": string;
}

export function fingerprint(settings: Settings): Fingerprint {
  return { "server.url": settings.server.url, "worker.token": createHash("sha256").update(settings.worker.token).digest("hex") };
}

/** Restart-only keys whose values differ between two fingerprints. */
export function changedRestartKeys(running: Fingerprint, next: Fingerprint): string[] {
  return RESTART_KEYS.filter((key) => running[key] !== next[key]);
}
