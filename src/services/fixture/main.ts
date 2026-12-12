// Entry point of the fixture agent process: `node main.ts '<step info JSON>'`. It behaves like an agent: works in
// its working directory (the run folder: writes and checks files there) and writes result.md.
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isSafeRelativePath } from "../../domain/workflow.ts";
import { asOneOf, asRecord, asString } from "../../lib/decode.ts";
import { attemptSeq, entryFor, FIXTURE_UNAVAILABLE_EXIT, parseFixtureScript, type FixtureEntry } from "./script.ts";

interface StepInfo {
  step_id: string;
  stage_id: string;
  type: "plan" | "task" | "synthesis";
  workdir: string;
  result_path: string;
  inputs_dir: string;
}

function decodeInfo(text: string): StepInfo {
  const r = asRecord(JSON.parse(text), "info");
  return {
    step_id: asString(r.step_id, "step_id"),
    stage_id: asString(r.stage_id, "stage_id"),
    type: asOneOf(r.type, "type", ["plan", "task", "synthesis"] as const),
    workdir: asString(r.workdir, "workdir"),
    result_path: asString(r.result_path, "result_path"),
    inputs_dir: asString(r.inputs_dir, "inputs_dir"),
  };
}

async function readOr(path: string, fallback: string): Promise<string> {
  return readFile(path, "utf8").catch(() => fallback);
}

function defaultEntry(info: StepInfo): FixtureEntry {
  if (info.type === "synthesis") return { outcome: "DONE", stage_result: "PASS" };
  return { outcome: "DONE" };
}

function inside(info: StepInfo, path: string): string {
  if (!isSafeRelativePath(path)) throw new Error(`fixture path ${JSON.stringify(path)} leaves the run folder`);
  return join(info.workdir, path);
}

async function writeFiles(info: StepInfo, files: Record<string, string>): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    const target = inside(info, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
  }
}

async function missingFiles(info: StepInfo, paths: readonly string[]): Promise<string[]> {
  const missing: string[] = [];
  for (const path of paths) await access(inside(info, path)).catch(() => missing.push(path));
  return missing;
}

function decision(info: StepInfo, entry: FixtureEntry): Record<string, unknown> {
  const out: Record<string, unknown> = { outcome: entry.outcome };
  if (entry.nodes !== undefined) out.nodes = entry.nodes;
  if (entry.stage_result !== undefined) out.stage_result = entry.stage_result;
  if (entry.finish_run !== undefined) out.finish_run = entry.finish_run;
  else if (info.type === "synthesis" && entry.outcome === "DONE" && entry.nodes === undefined) out.stage_result = "PASS";
  return out;
}

async function main(): Promise<void> {
  const info = decodeInfo(process.argv[2] ?? "{}");
  const task = await readOr(join(info.inputs_dir, "task.md"), "");
  const seq = attemptSeq(await readOr(join(info.inputs_dir, "attempts.md"), ""));
  let entry = entryFor(parseFixtureScript(task), info.step_id, seq) ?? defaultEntry(info);
  if (entry.sleep_ms) await new Promise((resolve) => setTimeout(resolve, entry.sleep_ms));
  if (entry.fail) {
    process.stderr.write(`fixture provider ${entry.fail === "UNAVAILABLE" ? "unavailable" : "failure"} for ${info.step_id}\n`);
    process.exitCode = entry.fail === "UNAVAILABLE" ? FIXTURE_UNAVAILABLE_EXIT : 3;
    return;
  }
  const missing = await missingFiles(info, entry.requires ?? []);
  if (missing.length > 0) entry = { outcome: "FAILED", result_md: `# ${info.step_id}\n\nMissing in the run folder: ${missing.join(", ")}.\n` };
  else if (entry.files) await writeFiles(info, entry.files);
  const body = entry.result_md ?? `# ${info.step_id}\n\nFixture ${entry.outcome} (attempt ${seq}).\n`;
  const json = entry.json ?? JSON.stringify(decision(info, entry), null, 2);
  await writeFile(info.result_path, `${body.trimEnd()}\n\n\`\`\`json\n${json}\n\`\`\`\n`);
  process.stdout.write(`fixture ${info.step_id} ${entry.outcome}\n`);
}

await main();
