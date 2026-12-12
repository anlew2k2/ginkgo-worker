// Enforce the layering of src/: each layer imports only the layers listed for it, and src never imports test/.
// Relative imports are resolved to their top-level folder under src/, except that the ginkgo-server client
// (src/services/ginkgo-client/) is a layer of its own: it sits under services but imports only domain and lib.
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SRC = join(ROOT, "src");

const ALLOWED: Readonly<Record<string, readonly string[]>> = {
  lib: [],
  domain: ["lib"],
  config: ["domain", "lib"],
  "ginkgo-client": ["domain", "lib"],
  services: ["ginkgo-client", "config", "domain", "lib"],
  usecases: ["services", "ginkgo-client", "config", "domain", "lib"],
  cli: ["usecases", "services", "ginkgo-client", "config", "domain", "lib"],
};

async function files(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await files(path)));
    else if (entry.name.endsWith(".ts")) out.push(path);
  }
  return out;
}

const IMPORT = /(?:^|\n)\s*(?:import|export)\s[^;]*?from\s+["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g;

function layerOf(path: string): string | null {
  const rel = relative(SRC, path);
  if (rel.startsWith("..")) return null;
  const [top, sub] = rel.split(sep);
  if (top === "services" && sub === "ginkgo-client") return "ginkgo-client";
  return top ?? null;
}

const problems: string[] = [];
for (const file of await files(SRC)) {
  const layer = layerOf(file);
  if (layer === null || !(layer in ALLOWED)) {
    problems.push(`${relative(ROOT, file)}: not inside a known layer`);
    continue;
  }
  const text = await readFile(file, "utf8");
  for (const match of text.matchAll(IMPORT)) {
    const spec = match[1] ?? match[2];
    if (!spec || !spec.startsWith(".")) continue;
    const target = resolve(dirname(file), spec);
    const targetLayer = layerOf(target);
    if (targetLayer === null) {
      problems.push(`${relative(ROOT, file)}: imports ${spec} outside src/`);
      continue;
    }
    if (targetLayer !== layer && !(ALLOWED[layer] ?? []).includes(targetLayer)) {
      problems.push(`${relative(ROOT, file)}: ${layer} may not import ${targetLayer} (${spec})`);
    }
  }
}
if (problems.length > 0) {
  console.error(problems.join("\n"));
  process.exitCode = 1;
} else {
  console.log("import layering check passed");
}
