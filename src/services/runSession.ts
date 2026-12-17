// The run's agent session on this worker (API 3.2): `data/sessions/<run_id>.json` names the provider session the
// run's `continue` steps go on in, and the actions that session was already given, so a resumed prompt does not
// repeat them. Steps marked `fresh` never read or write it. A missing or unreadable record means a new session.
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { isRecord } from "../lib/decode.ts";
import { readIfExists, writeAtomic } from "../lib/files.ts";

export interface SessionTokens {
  input_tokens: number;
  output_tokens: number;
  cached_tokens: number;
}

function decodeTokens(value: unknown): SessionTokens | null {
  if (!isRecord(value)) return null;
  const { input_tokens, output_tokens, cached_tokens } = value;
  const counts = [input_tokens, output_tokens, cached_tokens];
  if (!counts.every((n) => typeof n === "number" && Number.isFinite(n) && n >= 0)) return null;
  return { input_tokens: Number(input_tokens), output_tokens: Number(output_tokens), cached_tokens: Number(cached_tokens) };
}

export interface RunSession {
  provider: string;
  session_id: string;
  /** The workflow version the session ran; a session of another version is not continued. */
  workflow_hash: string;
  /** Ids of the actions whose full text this session was already given. */
  actions: string[];
  /** The provider session's cost so far as it reported it, to turn the next resumed step's report into that step's cost. */
  cost_usd?: number;
  /** The provider session's token totals so far, for providers that report totals (Codex), likewise. */
  tokens?: SessionTokens;
  updated_at: string;
}

const SAFE = /^[0-9a-fA-F-]{36}$/;

function sessionPath(sessionsRoot: string, runId: string): string {
  if (!SAFE.test(runId)) throw new Error(`unsafe run id ${JSON.stringify(runId)}`);
  return join(sessionsRoot, `${runId}.json`);
}

function decode(text: string): RunSession | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  const { provider, session_id, workflow_hash, actions, updated_at, cost_usd } = value;
  const tokens = decodeTokens(value.tokens);
  if (typeof provider !== "string" || typeof session_id !== "string" || typeof workflow_hash !== "string" || typeof updated_at !== "string") return null;
  if (!Array.isArray(actions) || !actions.every((a): a is string => typeof a === "string")) return null;
  return {
    provider,
    session_id,
    workflow_hash,
    actions,
    updated_at,
    ...(typeof cost_usd === "number" && cost_usd >= 0 ? { cost_usd } : {}),
    ...(tokens ? { tokens } : {}),
  };
}

/** The run's session record, or null when there is none or it cannot be read. */
export async function readRunSession(sessionsRoot: string, runId: string): Promise<RunSession | null> {
  const text = await readIfExists(sessionPath(sessionsRoot, runId)).catch(() => null);
  return text === null ? null : decode(text);
}

export async function writeRunSession(sessionsRoot: string, runId: string, session: Omit<RunSession, "updated_at">): Promise<void> {
  const record: RunSession = { ...session, updated_at: new Date().toISOString() };
  await writeAtomic(sessionPath(sessionsRoot, runId), `${JSON.stringify(record, null, 2)}\n`);
}

export async function clearRunSession(sessionsRoot: string, runId: string): Promise<void> {
  await rm(sessionPath(sessionsRoot, runId), { force: true });
}
