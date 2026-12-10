// Stop a process group: SIGTERM to the group, bounded grace, SIGKILL to the group, then confirm it is empty.
import { errnoCode } from "../../lib/decode.ts";
import { sleep } from "../../lib/time.ts";
import { groupAlive } from "./processIdentity.ts";

export type GroupExit = "CONFIRMED" | "UNCONFIRMED";

export interface StopOptions {
  graceMs: number;
  pollMs?: number;
  /** How long to wait for the kernel to remove a killed group. */
  killConfirmMs?: number;
}

function signalGroup(pgid: number, signal: NodeJS.Signals): "sent" | "gone" | "denied" {
  try {
    process.kill(-pgid, signal);
    return "sent";
  } catch (error) {
    const code = errnoCode(error);
    if (code === "ESRCH") return "gone";
    if (code === "EPERM") return "denied";
    throw new Error(`cannot signal process group ${pgid}`, { cause: error });
  }
}

async function waitForEmpty(pgid: number, ms: number, pollMs: number): Promise<boolean> {
  const until = Date.now() + ms;
  while (groupAlive(pgid)) {
    if (Date.now() >= until) return false;
    await sleep(pollMs);
  }
  return true;
}

/** TERM, grace, KILL, confirm. Never signals pgid < 2 (that would reach unrelated processes). */
export async function stopGroup(pgid: number, options: StopOptions): Promise<GroupExit> {
  if (!Number.isSafeInteger(pgid) || pgid < 2) throw new RangeError(`not a process group: ${pgid}`);
  const pollMs = options.pollMs ?? 25;
  const observed = (): GroupExit => (groupAlive(pgid) ? "UNCONFIRMED" : "CONFIRMED");
  const term = signalGroup(pgid, "SIGTERM");
  if (term === "gone") return "CONFIRMED";
  if (term === "denied") return observed();
  if (await waitForEmpty(pgid, options.graceMs, pollMs)) return "CONFIRMED";
  const kill = signalGroup(pgid, "SIGKILL");
  if (kill === "gone") return "CONFIRMED";
  if (kill === "denied") return observed();
  return (await waitForEmpty(pgid, options.killConfirmMs ?? 2_000, pollMs)) ? "CONFIRMED" : "UNCONFIRMED";
}
