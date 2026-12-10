// Process identity and process-group liveness, through `ps` and signal 0 (portable across macOS and Linux).
// A process is identified by (pid, pgid, kernel start time): a recycled pid never matches a journaled identity.
import { execFile } from "node:child_process";
import { errnoCode } from "../../lib/decode.ts";

export interface ProcessIdentity {
  pid: number;
  pgid: number;
  /** Kernel start time as printed by `ps -o lstart=` in the C locale. */
  start: string;
}

function ps(pid: number): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("ps", ["-o", "pid=,pgid=,lstart=", "-p", String(pid)], { env: { ...process.env, LC_ALL: "C", LANG: "C" }, timeout: 5_000 }, (error, stdout) => {
      // `ps -p` exits 1 when the process does not exist.
      resolve(error ? null : stdout);
    });
  });
}

/** The live process with this pid, or null when it does not exist. */
export async function identityOf(pid: number): Promise<ProcessIdentity | null> {
  if (!Number.isSafeInteger(pid) || pid < 2) return null;
  const out = await ps(pid);
  const match = out ? /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/m.exec(out) : null;
  if (!match?.[1] || !match[2] || !match[3]) return null;
  if (Number(match[1]) !== pid) return null;
  return { pid, pgid: Number(match[2]), start: match[3].replace(/\s+/g, " ") };
}

export function sameProcess(recorded: ProcessIdentity, live: ProcessIdentity | null): boolean {
  return live !== null && live.pid === recorded.pid && live.pgid === recorded.pgid && live.start === recorded.start;
}

/** True while any process belongs to the group. ESRCH proves the group is empty. */
export function groupAlive(pgid: number): boolean {
  if (!Number.isSafeInteger(pgid) || pgid < 2) throw new RangeError(`not a process group: ${pgid}`);
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    const code = errnoCode(error);
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    throw new Error(`cannot probe process group ${pgid}`, { cause: error });
  }
}
