// The package version, sent as X-WORKER-VERSION (G9). package.json sits two levels above both src/cli and dist/cli.
import { readFileSync } from "node:fs";
import { asRecord, asString } from "../lib/decode.ts";

export function packageVersion(): string {
  const pkg: unknown = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
  return asString(asRecord(pkg, "package.json").version, "package.json.version", { min: 1, max: 64 });
}
