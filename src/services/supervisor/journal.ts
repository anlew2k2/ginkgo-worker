// Journal of running provider process groups: one JSON file per attempt under data/supervisor/.
// Written before the provider executes and removed once its group is confirmed gone, so a restarted worker
// can stop every group a crashed worker left behind (G8).
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { asInt, asRecord, asString, errnoCode } from "../../lib/decode.ts";
import { readIfExists, writeAtomic } from "../../lib/files.ts";
import type { ProcessIdentity } from "./processIdentity.ts";

export interface JournalEntry {
  key: string;
  label: string;
  group: ProcessIdentity;
  started_at: string;
}

const SAFE_KEY = /^[A-Za-z0-9._-]{1,128}$/;

function entryPath(dir: string, key: string): string {
  if (!SAFE_KEY.test(key)) throw new Error(`unsafe journal key ${JSON.stringify(key)}`);
  return join(dir, `${key}.json`);
}

export async function writeEntry(dir: string, entry: JournalEntry): Promise<void> {
  await writeAtomic(entryPath(dir, entry.key), `${JSON.stringify(entry)}\n`);
}

export async function removeEntry(dir: string, key: string): Promise<void> {
  await rm(entryPath(dir, key), { force: true });
}

export function decodeEntry(value: unknown): JournalEntry {
  const r = asRecord(value, "journal");
  const g = asRecord(r.group, "journal.group");
  return {
    key: asString(r.key, "journal.key", { pattern: SAFE_KEY }),
    label: asString(r.label, "journal.label"),
    group: {
      pid: asInt(g.pid, "journal.group.pid", { min: 2 }),
      pgid: asInt(g.pgid, "journal.group.pgid", { min: 2 }),
      start: asString(g.start, "journal.group.start", { min: 1 }),
    },
    started_at: asString(r.started_at, "journal.started_at"),
  };
}

export interface JournalListing {
  entries: JournalEntry[];
  /** Files that could not be decoded; the caller removes them. */
  corrupt: string[];
}

export async function listEntries(dir: string): Promise<JournalListing> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return { entries: [], corrupt: [] };
    throw new Error(`cannot read journal ${dir}`, { cause: error });
  }
  const listing: JournalListing = { entries: [], corrupt: [] };
  for (const name of names.filter((n) => n.endsWith(".json")).toSorted()) {
    const path = join(dir, name);
    const text = await readIfExists(path);
    if (text === null) continue;
    try {
      listing.entries.push(decodeEntry(JSON.parse(text)));
    } catch {
      listing.corrupt.push(path);
    }
  }
  return listing;
}
