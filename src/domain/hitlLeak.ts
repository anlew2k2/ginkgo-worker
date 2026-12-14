// F1 (spec v2.6.0 D2): a NEEDS_HUMAN result.md is the question the user reads, so it must not carry the step's
// internal scaffolding (run folder or attempt paths, checksums, "What I did" / "Evidence" sections). The worker only
// reports these signals (log-only pilot); it never rejects the result for them.

export type HitlLeakSignal = "run_folder" | "attempt_dir" | "sha256" | "what_i_did" | "evidence_heading";

export interface HitlLeakPaths {
  /** The run folder of this run on this worker. */
  runFolder: string;
  /** The attempt directory of this attempt. */
  attemptDir: string;
}

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const RUN_FOLDER_PATH = new RegExp(`data/runs/${UUID}`, "i");
const ATTEMPT_DIR_PATH = new RegExp(`attempts/${UUID}`, "i");
const SHA256 = /\bsha-?256\b|\b[0-9a-f]{64}\b/i;
const WHAT_I_DID = /^\s{0,3}#{1,6}\s*what (?:i did|was done)\b/im;
const EVIDENCE_HEADING = /^\s{0,3}#{1,6}\s*evidence\b/im;

function mentionsPath(markdown: string, path: string): boolean {
  const trimmed = path.replace(/\/+$/, "");
  return trimmed.length > 1 && markdown.includes(trimmed);
}

/** The leak signals found in the Markdown body of a NEEDS_HUMAN result; empty when the question is clean. */
export function hitlLeakSignals(markdown: string, paths: HitlLeakPaths): HitlLeakSignal[] {
  const signals: HitlLeakSignal[] = [];
  if (mentionsPath(markdown, paths.runFolder) || RUN_FOLDER_PATH.test(markdown)) signals.push("run_folder");
  if (mentionsPath(markdown, paths.attemptDir) || ATTEMPT_DIR_PATH.test(markdown)) signals.push("attempt_dir");
  if (SHA256.test(markdown)) signals.push("sha256");
  if (WHAT_I_DID.test(markdown)) signals.push("what_i_did");
  if (EVIDENCE_HEADING.test(markdown)) signals.push("evidence_heading");
  return signals;
}
