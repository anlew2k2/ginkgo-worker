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
    workspaces: string[];
    concurrencies: number;
    providers: ProviderName[];
    mode: "personal" | "share";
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
  onlyKeys(worker, "worker", ["token", "name", "workspaces", "concurrencies", "providers", "mode"]);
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
      concurrencies: worker.concurrencies === undefined ? 1 : asInt(worker.concurrencies, "worker.concurrencies", { min: 1, max: 64 }),
      providers,
      mode: worker.mode === undefined ? "share" : asOneOf(worker.mode, "worker.mode", ["personal", "share"] as const),
    },
  };
}

function yamlPosition(error: unknown): string {
  const pos = error instanceof YAMLError ? error.linePos?.[0] : undefined;
  return pos ? ` (line ${pos.line}, column ${pos.col})` : "";
}

/** Read and validate settings.yaml; refuses a file whose mode is not 0600. Never includes the token in errors. */
export async function loadSettings(path: string): Promise<Settings> {
  let mode: number;
  try {
    mode = (await stat(path)).mode & 0o777;
  } catch (error) {
    throw new SettingsError(`cannot read ${path}`, { cause: error });
  }
  if (mode !== 0o600)
    throw new SettingsError(`${path} must have mode 0600 (it holds the worker token), but has ${mode.toString(8).padStart(4, "0")}; run: chmod 600 ${path}`);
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
