// Startup cleanup of provider groups left by an earlier worker process (G8). A group is signalled when its leader
// is verifiably the journaled process (same pid, group and start time), or when the leader is gone but members of
// its group remain. A pid that now leads another process's group is never signalled.
import { rm } from "node:fs/promises";
import { stopGroup, type GroupExit } from "./groupControl.ts";
import { listEntries, removeEntry } from "./journal.ts";
import { groupAlive, identityOf, sameProcess } from "./processIdentity.ts";

export interface ReapedGroup {
  key: string;
  label: string;
  /** "stopped": the group was stopped; "gone": nothing was left; "unverified": the pid leads an unrelated group now. */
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
    } else if (live !== null) {
      // The pid now belongs to another process that leads its own group: never signal it.
      groups.push({ key: entry.key, label: entry.label, result: "unverified", groupExit: "UNCONFIRMED" });
    } else if (groupAlive(entry.group.pgid)) {
      // The leader is gone but members of its group remain; a pgid is not reused while its group has members.
      groups.push({ key: entry.key, label: entry.label, result: "stopped", groupExit: await stopGroup(entry.group.pgid, { graceMs }) });
    } else {
      groups.push({ key: entry.key, label: entry.label, result: "gone", groupExit: "CONFIRMED" });
    }
    // A stopped group whose exit could not be confirmed stays journaled for the next start.
    if (groups.at(-1)?.result !== "stopped" || groups.at(-1)?.groupExit === "CONFIRMED") await removeEntry(journalDir, entry.key);
  }
  for (const path of listing.corrupt) await rm(path, { force: true });
  return { groups, corrupt: listing.corrupt };
}
