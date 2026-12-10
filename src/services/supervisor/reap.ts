// Startup cleanup of provider groups left by an earlier worker process (G8). A group is signalled only when its
// leader is verifiably the journaled process (same pid, group and start time); a recycled pid never is.
import { rm } from "node:fs/promises";
import { stopGroup, type GroupExit } from "./groupControl.ts";
import { listEntries, removeEntry } from "./journal.ts";
import { groupAlive, identityOf, sameProcess } from "./processIdentity.ts";

export interface ReapedGroup {
  key: string;
  label: string;
  /** "stopped": the verified group was stopped; "gone": nothing was left; "unverified": members may remain but the leader did not match. */
  result: "stopped" | "gone" | "unverified";
  groupExit: GroupExit;
}

export interface ReapReport {
  groups: ReapedGroup[];
  corrupt: string[];
}

export async function reapJournal(journalDir: string, graceMs: number): Promise<ReapReport> {
  const listing = await listEntries(journalDir);
  const groups: ReapedGroup[] = [];
  for (const entry of listing.entries) {
    const live = await identityOf(entry.group.pid);
    if (sameProcess(entry.group, live)) {
      groups.push({ key: entry.key, label: entry.label, result: "stopped", groupExit: await stopGroup(entry.group.pgid, { graceMs }) });
    } else if (groupAlive(entry.group.pgid)) {
      groups.push({ key: entry.key, label: entry.label, result: "unverified", groupExit: "UNCONFIRMED" });
    } else {
      groups.push({ key: entry.key, label: entry.label, result: "gone", groupExit: "CONFIRMED" });
    }
    await removeEntry(journalDir, entry.key);
  }
  for (const path of listing.corrupt) await rm(path, { force: true });
  return { groups, corrupt: listing.corrupt };
}
