// The fixture script: a fenced ```ginkgo-fixture YAML block in the task content (D5).
//   steps:
//     "<step_id>":              # one entry per attempt; the last entry repeats
//       - outcome: DONE          # DONE | NO_OP | NEEDS_HUMAN | FAILED
//         result_md: "text"      # optional Markdown body
//         nodes: [...]           # plan / replan
//         stage_result: PASS
//         finish_run: true       # synthesis: end the run early
//         files: {"path": "content"}   # written into the working directory (the run folder)
//         requires: ["path"]     # files that must already be in the run folder; FAILED when one is missing
//         fail: PROVIDER         # exit non-zero without a result; UNAVAILABLE plays a provider that cannot run
//         json: "raw text"       # replaces the JSON block (invalid-output tests)
//         sleep_ms: 1000         # wait before acting (timeout and cancel tests)
// Without an entry: plan → DONE with no nodes; task → DONE; synthesis → DONE + PASS.
import { parse } from "yaml";
import { asArray, asBool, asInt, asOneOf, asRecord, asString, isRecord } from "../../lib/decode.ts";

/** Exit code of the fixture agent for `fail: UNAVAILABLE` (EX_UNAVAILABLE). */
export const FIXTURE_UNAVAILABLE_EXIT = 69;

export interface FixtureEntry {
  outcome: "DONE" | "NO_OP" | "NEEDS_HUMAN" | "FAILED";
  result_md?: string;
  nodes?: unknown[];
  stage_result?: "PASS" | "NO_OP";
  finish_run?: boolean;
  files?: Record<string, string>;
  requires?: string[];
  fail?: "PROVIDER" | "UNAVAILABLE";
  json?: string;
  sleep_ms?: number;
}

export interface FixtureScript {
  steps: Record<string, FixtureEntry[]>;
}

const BLOCK = /```ginkgo-fixture[ \t]*\r?\n([\s\S]*?)\r?\n```/;

function decodeEntry(value: unknown, path: string): FixtureEntry {
  const r = asRecord(value, path);
  const entry: FixtureEntry = {
    outcome: r.outcome === undefined ? "DONE" : asOneOf(r.outcome, `${path}.outcome`, ["DONE", "NO_OP", "NEEDS_HUMAN", "FAILED"] as const),
  };
  if (r.result_md !== undefined) entry.result_md = asString(r.result_md, `${path}.result_md`);
  if (r.nodes !== undefined) entry.nodes = asArray(r.nodes, `${path}.nodes`);
  if (r.stage_result !== undefined) entry.stage_result = asOneOf(r.stage_result, `${path}.stage_result`, ["PASS", "NO_OP"] as const);
  if (r.finish_run !== undefined) entry.finish_run = asBool(r.finish_run, `${path}.finish_run`);
  if (r.files !== undefined) {
    const files: Record<string, string> = {};
    for (const [file, content] of Object.entries(asRecord(r.files, `${path}.files`))) files[file] = asString(content, `${path}.files.${file}`);
    entry.files = files;
  }
  if (r.requires !== undefined) entry.requires = asArray(r.requires, `${path}.requires`).map((f, i) => asString(f, `${path}.requires[${i}]`, { min: 1 }));
  if (r.fail !== undefined) entry.fail = asOneOf(r.fail, `${path}.fail`, ["PROVIDER", "UNAVAILABLE"] as const);
  if (r.json !== undefined) entry.json = asString(r.json, `${path}.json`);
  if (r.sleep_ms !== undefined) entry.sleep_ms = asInt(r.sleep_ms, `${path}.sleep_ms`, { min: 0 });
  return entry;
}

export function parseFixtureScript(taskContent: string): FixtureScript {
  const block = BLOCK.exec(taskContent)?.[1];
  if (block === undefined) return { steps: {} };
  const root: unknown = parse(block);
  if (!isRecord(root) || root.steps === undefined) return { steps: {} };
  const steps: Record<string, FixtureEntry[]> = {};
  for (const [stepId, entries] of Object.entries(asRecord(root.steps, "steps"))) {
    steps[stepId] = asArray(entries, `steps.${stepId}`).map((e, i) => decodeEntry(e, `steps.${stepId}[${i}]`));
  }
  return { steps };
}

/** The entry for attempt `seq` (from 1): the last entry repeats; null when the step has no entries. */
export function entryFor(script: FixtureScript, stepId: string, seq: number): FixtureEntry | null {
  const entries = script.steps[stepId];
  if (!entries || entries.length === 0) return null;
  return entries[Math.min(seq, entries.length) - 1] ?? null;
}

/** Attempt sequence number from attempts.md: earlier attempts plus one. */
export function attemptSeq(attemptsMd: string): number {
  return attemptsMd.split("\n").filter((line) => line.startsWith("- Attempt ")).length + 1;
}
