// Copy the server contract into contracts/server-openapi.yaml and stamp `info.x-ginkgo-server-commit` (C3).
// Usage: node scripts/sync-contract.ts <path-or-url> <server-commit-sha>
// The script never reads the server repository on its own: the caller supplies the file and the sha.
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const TARGET = fileURLToPath(new URL("../contracts/server-openapi.yaml", import.meta.url));
const SHA = /^[0-9a-f]{7,40}$/;
const STAMP_KEY = "x-ginkgo-server-commit";

async function readSource(source: string): Promise<string> {
  if (!/^https?:\/\//.test(source)) return readFile(source, "utf8");
  const response = await fetch(source);
  if (!response.ok) throw new Error(`GET ${source} returned ${response.status}`);
  return response.text();
}

/** Insert the stamp as the first key of the top-level `info:` block, replacing an earlier stamp. */
export function stamp(text: string, sha: string): string {
  const lines = text.split("\n").filter((line) => !line.startsWith(`  ${STAMP_KEY}:`));
  const at = lines.findIndex((line) => line === "info:");
  if (at < 0) throw new Error("the contract has no top-level `info:` block");
  lines.splice(at + 1, 0, `  ${STAMP_KEY}: "${sha}"`);
  return lines.join("\n");
}

function stampedCommit(text: string): unknown {
  const doc: unknown = parse(text);
  if (typeof doc !== "object" || doc === null || !("info" in doc)) return undefined;
  const info: unknown = doc.info;
  if (typeof info !== "object" || info === null || !(STAMP_KEY in info)) return undefined;
  return Object.entries(info).find(([key]) => key === STAMP_KEY)?.[1];
}

async function main(): Promise<void> {
  const [source, sha] = process.argv.slice(2);
  if (!source || !sha || !SHA.test(sha)) {
    console.error("usage: node scripts/sync-contract.ts <path-or-url> <server-commit-sha>");
    process.exitCode = 2;
    return;
  }
  const stamped = stamp(await readSource(source), sha);
  if (stampedCommit(stamped) !== sha) throw new Error("stamped contract does not parse back with the commit");
  await writeFile(TARGET, stamped);
  console.log(`wrote ${TARGET} (${STAMP_KEY}: ${sha})`);
}

await main();
