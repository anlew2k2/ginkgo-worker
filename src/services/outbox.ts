// The completion outbox (R-4, W-11): before the worker sends `complete` or `release`, it writes the exact body to
// `data/outbox/<attempt_id>.json` (mode 0600, atomic), and removes the file once the server gave a final answer. A
// body the server never acknowledged (it was unreachable until the lease ran out, or the worker crashed) is sent again
// at the next start, before the leftover leases are released: the server's replay rule (same body → stored reply)
// makes that resend safe, so the stored body is sent byte for byte as it was written.
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Completion } from "./ginkgo-client/decode.ts";
import { errnoCode, isRecord } from "../lib/decode.ts";
import { readIfExists, TEMP_SUFFIX, writeAtomic } from "../lib/files.ts";
import type { Logger } from "../lib/log.ts";

export type OutboxEntry =
  | { kind: "complete"; attempt_id: string; body: Completion; written_at: string }
  | { kind: "release"; attempt_id: string; run_id: string; workflow_version: string; reason: string; keep_hold?: true; written_at: string };

const SAFE = /^[0-9a-fA-F-]{36}$/;
const OUTCOMES: readonly unknown[] = ["DONE", "NO_OP", "NEEDS_HUMAN", "FAILED", "CANCELLED"];
const CAUSES: readonly unknown[] = ["PROVIDER", "INVALID_OUTPUT", "TIMEOUT", "HARNESS", "BLOCKED"];
const COMPLETION_KEYS = ["outcome", "failure", "nodes", "stage_result", "finish_run", "usage", "workflow_version", "result_md"];
const USAGE_COUNTS = ["input_tokens", "output_tokens", "cached_tokens", "cache_write_tokens", "cost_usd", "invocations"];

function entryPath(dir: string, attemptId: string): string {
  if (!SAFE.test(attemptId)) throw new Error(`unsafe attempt id ${JSON.stringify(attemptId)}`);
  return join(dir, `${attemptId}.json`);
}

const isStringArray = (value: unknown): boolean => Array.isArray(value) && value.every((v) => typeof v === "string");

function isNode(value: unknown): boolean {
  return (
    isRecord(value) && typeof value.id === "string" && typeof value.content === "string" && isStringArray(value.depends_on) && isStringArray(value.actions)
  );
}

function isUsage(value: unknown): boolean {
  if (!isRecord(value) || typeof value.provider !== "string" || !(value.model === null || typeof value.model === "string")) return false;
  return USAGE_COUNTS.every((key) => value[key] === undefined || (typeof value[key] === "number" && Number.isFinite(value[key])));
}

/** A completion body as this worker writes it; checked field by field, so the parsed object is sent unchanged. */
export function isCompletion(value: unknown): value is Completion {
  if (!isRecord(value) || Object.keys(value).some((key) => !COMPLETION_KEYS.includes(key))) return false;
  const { outcome, failure, nodes, stage_result, finish_run, usage, workflow_version, result_md } = value;
  if (!OUTCOMES.includes(outcome) || typeof workflow_version !== "string" || typeof result_md !== "string") return false;
  if (failure !== undefined && !(isRecord(failure) && CAUSES.includes(failure.cause) && typeof failure.detail === "string")) return false;
  if (nodes !== undefined && !(Array.isArray(nodes) && nodes.every(isNode))) return false;
  if (stage_result !== undefined && stage_result !== "PASS" && stage_result !== "NO_OP") return false;
  if (finish_run !== undefined && typeof finish_run !== "boolean") return false;
  return usage === undefined || isUsage(usage);
}

function decode(value: unknown): OutboxEntry | null {
  if (!isRecord(value) || typeof value.attempt_id !== "string" || !SAFE.test(value.attempt_id) || typeof value.written_at !== "string") return null;
  const { attempt_id, written_at } = value;
  if (value.kind === "complete") return isCompletion(value.body) ? { kind: "complete", attempt_id, body: value.body, written_at } : null;
  if (value.kind !== "release") return null;
  const { run_id, workflow_version, reason } = value;
  if (typeof run_id !== "string" || typeof workflow_version !== "string" || typeof reason !== "string" || reason.length === 0) return null;
  if (value.keep_hold !== undefined && value.keep_hold !== true) return null;
  return { kind: "release", attempt_id, run_id, workflow_version, reason, ...(value.keep_hold === true ? { keep_hold: true as const } : {}), written_at };
}

type NewEntry = { kind: "complete"; attempt_id: string; body: Completion } | Omit<Extract<OutboxEntry, { kind: "release" }>, "written_at">;

/** Write (or replace) the attempt's entry before its body is sent. */
export async function writeOutbox(dir: string, entry: NewEntry): Promise<void> {
  const written: OutboxEntry = { ...entry, written_at: new Date().toISOString() };
  await writeAtomic(entryPath(dir, entry.attempt_id), `${JSON.stringify(written)}\n`, 0o600, { durable: true });
}

/** Remove the attempt's entry once the server gave a final answer. */
export async function removeOutbox(dir: string, attemptId: string): Promise<void> {
  await rm(entryPath(dir, attemptId), { force: true });
}

/** Whether the attempt still has an entry. */
export async function inOutbox(dir: string, attemptId: string): Promise<boolean> {
  return (await readIfExists(entryPath(dir, attemptId)).catch(() => null)) !== null;
}

/**
 * Temp files of writes a crash interrupted. Only at start (listOutbox runs before any attempt), so no write in
 * progress loses its temp file.
 */
async function removeOrphanedTemps(dir: string, log: Logger): Promise<void> {
  const names = await readdir(dir).catch(() => []);
  for (const name of names.filter((n) => n.endsWith(TEMP_SUFFIX))) {
    log.info("outbox.orphan_removed", { file: name });
    await rm(join(dir, name), { force: true });
  }
}

/** The entries left in the outbox (call it at start); one that cannot be decoded cannot be sent either, so it is removed with a log line. */
export async function listOutbox(dir: string, log: Logger): Promise<OutboxEntry[]> {
  await removeOrphanedTemps(dir, log);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return [];
    throw new Error(`cannot read ${dir}`, { cause: error });
  }
  const entries: OutboxEntry[] = [];
  for (const name of names.filter((n) => n.endsWith(".json")).toSorted()) {
    const path = join(dir, name);
    const text = await readIfExists(path);
    if (text === null) continue;
    let entry: OutboxEntry | null = null;
    try {
      entry = decode(JSON.parse(text));
    } catch {
      entry = null;
    }
    if (entry === null || `${entry.attempt_id}.json` !== name) {
      log.warn("outbox.corrupt_removed", { file: name });
      await rm(path, { force: true });
      continue;
    }
    entries.push(entry);
  }
  return entries;
}
