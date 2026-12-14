// Sync missing settings.yaml fields from templates/settings.yaml on worker start, without overriding existing values.
import { readFile, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { isMap, isScalar, parseDocument, type Pair, type YAMLMap } from "yaml";
import { errnoCode } from "../lib/decode.ts";
import { writeAtomic } from "../lib/files.ts";
import { assertSettingsMode, SettingsError, yamlPosition } from "./settings.ts";

/** Package-level templates/settings.yaml path (same relative depth from src/config/ and dist/config/). */
export const SETTINGS_TEMPLATE_PATH = fileURLToPath(new URL("../../templates/settings.yaml", import.meta.url));

export interface SettingsSyncResult {
  created: boolean;
  addedKeys: string[];
}

function scalarKey(pair: Pair): string | null {
  return isScalar(pair.key) && typeof pair.key.value === "string" ? pair.key.value : null;
}

function leafPaths(pair: Pair, prefix: string): string[] {
  const key = scalarKey(pair);
  if (key === null) return [];
  const path = prefix ? `${prefix}.${key}` : key;
  if (isMap(pair.value) && pair.value.items.length > 0) {
    return pair.value.items.flatMap((child) => leafPaths(child, path));
  }
  return [path];
}

function mergeMissing(target: YAMLMap, template: YAMLMap, prefix = ""): string[] {
  const added: string[] = [];
  for (const pair of template.items) {
    const key = scalarKey(pair);
    if (key === null) continue;
    const path = prefix ? `${prefix}.${key}` : key;
    const existing = target.items.find((item) => scalarKey(item) === key);
    if (!existing) {
      target.add(pair.clone());
      added.push(...leafPaths(pair, prefix));
      continue;
    }
    if (isMap(existing.value) && isMap(pair.value)) {
      added.push(...mergeMissing(existing.value, pair.value, path));
    }
  }
  return added;
}

/**
 * Ensure `settingsPath` exists and contains every key defined in `templatePath`.
 * Creates a missing file with mode 0600, refuses an existing file whose mode is not 0600 without modifying it,
 * and fills missing keys without overriding any existing values.
 */
export async function syncSettingsFromTemplate(settingsPath: string, templatePath = SETTINGS_TEMPLATE_PATH): Promise<SettingsSyncResult> {
  const templateText = await readFile(templatePath, "utf8").catch((error: unknown) => {
    throw new SettingsError(`cannot read settings template ${templatePath}`, { cause: error });
  });
  const templateDoc = parseDocument(templateText);
  if (templateDoc.errors.length > 0 || !isMap(templateDoc.contents)) {
    throw new SettingsError(`invalid settings template ${templatePath}${yamlPosition(templateDoc.errors[0])}`);
  }
  const allKeys = templateDoc.contents.items.flatMap((pair) => leafPaths(pair, ""));

  let mode: number;
  try {
    mode = (await stat(settingsPath)).mode & 0o777;
  } catch (error) {
    if (errnoCode(error) === "ENOENT") {
      await writeAtomic(settingsPath, templateText, 0o600);
      return { created: true, addedKeys: allKeys };
    }
    throw new SettingsError(`cannot read ${settingsPath}`, { cause: error });
  }

  assertSettingsMode(settingsPath, mode);

  const targetText = await readFile(settingsPath, "utf8").catch((error: unknown) => {
    throw new SettingsError(`cannot read ${settingsPath}`, { cause: error });
  });
  const targetDoc = parseDocument(targetText);
  if (targetDoc.errors.length > 0) {
    // Keep only position so a secret token on the offending line is never echoed.
    throw new SettingsError(`${settingsPath} is not valid YAML${yamlPosition(targetDoc.errors[0])}`);
  }

  if (targetDoc.contents === null) {
    const nextText = targetText.trim().length === 0 ? templateText : `${targetText.endsWith("\n") ? targetText : `${targetText}\n`}${templateText}`;
    await writeAtomic(settingsPath, nextText, 0o600);
    return { created: false, addedKeys: allKeys };
  }

  if (!isMap(targetDoc.contents)) {
    return { created: false, addedKeys: [] };
  }

  const addedKeys = mergeMissing(targetDoc.contents, templateDoc.contents);
  if (addedKeys.length === 0) {
    return { created: false, addedKeys: [] };
  }

  await writeAtomic(settingsPath, targetDoc.toString(), 0o600);
  return { created: false, addedKeys };
}
