#!/usr/bin/env node
// ginkgo-worker: `start`, `path`, `apply`, `drain` (W3). Nothing else.
import { resolvePaths } from "../config/paths.ts";
import { createLogger } from "../lib/log.ts";
import { applyCommand, drainCommand, pathCommand, startCommand, type CommandEnv } from "./commands.ts";
import { packageVersion } from "./version.ts";

const USAGE = "usage: ginkgo-worker <start|path|apply|drain>";

async function main(argv: readonly string[]): Promise<number> {
  const command = argv[0];
  const env: CommandEnv = {
    paths: resolvePaths(process.env),
    log: createLogger(process.env.GINKGO_LOG_LEVEL === "debug" ? "debug" : "info"),
    out: (line) => process.stdout.write(`${line}\n`),
    env: process.env,
    workerVersion: packageVersion(),
  };
  if (argv.length !== 1) {
    env.out(USAGE);
    return 2;
  }
  if (command === "path") return pathCommand(env);
  if (command === "apply") return applyCommand(env);
  if (command === "start") return startCommand(env);
  if (command === "drain") return drainCommand(env);
  env.out(USAGE);
  return 2;
}

process.exitCode = await main(process.argv.slice(2));
