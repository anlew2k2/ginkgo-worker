// Fail when a handwritten TypeScript file (source, test or script) exceeds 512 physical lines.
// Generated code (src/services/ginkgo-client/generated) is exempt.
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const LIMIT = 512;
const ROOTS = ["src", "scripts", "test"];
const EXEMPT = ["src/services/ginkgo-client/generated/"];

async function files(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const out: string[] = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await files(path)));
    else if (entry.name.endsWith(".ts")) out.push(path);
  }
  return out;
}

const offenders: string[] = [];
for (const root of ROOTS) {
  for (const path of await files(join(ROOT, root))) {
    const rel = relative(ROOT, path);
    if (EXEMPT.some((prefix) => rel.startsWith(prefix))) continue;
    const text = await readFile(path, "utf8");
    const lines = text.endsWith("\n") ? text.split("\n").length - 1 : text.split("\n").length;
    if (lines > LIMIT) offenders.push(`${rel}: ${lines} lines`);
  }
}
if (offenders.length > 0) {
  console.error(`files over ${LIMIT} lines:\n${offenders.join("\n")}`);
  process.exitCode = 1;
} else {
  console.log(`size check passed (limit ${LIMIT} lines)`);
}
