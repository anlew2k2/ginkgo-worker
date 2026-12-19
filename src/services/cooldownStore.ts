// Provider cooldowns across restarts (R-2, W-2): `data/cooldowns.json` holds each cooling provider's end time, so a
// restarted worker does not claim and release runs again while every provider is still over its quota. The file is
// decoded on load; an entry that ended, cannot be read or lies too far ahead is dropped with a log line.
import type { Cooldowns } from "../domain/cooldown.ts";
import { isRecord } from "../lib/decode.ts";
import { readIfExists, writeAtomic } from "../lib/files.ts";
import type { Logger } from "../lib/log.ts";

/** Load saved cooldowns into `cooldowns`. A missing file means none; an unreadable one is logged and ignored. */
export async function loadCooldowns(path: string, cooldowns: Cooldowns, log: Logger, nowMs: number = Date.now()): Promise<void> {
  let text: string | null;
  try {
    text = await readIfExists(path);
  } catch (error) {
    log.warn("cooldowns.unreadable", { path, error });
    return;
  }
  if (text === null) return;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    log.warn("cooldowns.corrupt", { path, error });
    return;
  }
  const providers = isRecord(value) ? value.providers : undefined;
  if (!isRecord(providers)) {
    log.warn("cooldowns.corrupt", { path, reason: "no providers object" });
    return;
  }
  for (const [provider, until] of Object.entries(providers)) {
    const ms = typeof until === "string" ? Date.parse(until) : Number.NaN;
    if (cooldowns.restore(provider, ms, nowMs)) log.info("cooldowns.restored", { provider, until });
    else log.info("cooldowns.ignored", { provider, reason: Number.isNaN(ms) ? "not a time" : "ended or out of range" });
  }
}

/** Saves in progress by path: two attempts that cool providers down at once must not finish out of order. */
const saving = new Map<string, Promise<void>>();

/** Save the cooldowns that have not ended (atomic write, mode 0600), after any save of the same file in progress. */
export async function saveCooldowns(path: string, cooldowns: Cooldowns, nowMs: number = Date.now()): Promise<void> {
  const previous = saving.get(path) ?? Promise.resolve();
  const next = previous.then(async () => {
    const providers: Record<string, string> = {};
    for (const [provider, until] of Object.entries(cooldowns.active(nowMs))) providers[provider] = new Date(until).toISOString();
    await writeAtomic(path, `${JSON.stringify({ providers }, null, 2)}\n`);
  });
  const settled = next.catch(() => undefined);
  saving.set(path, settled);
  try {
    await next;
  } finally {
    if (saving.get(path) === settled) saving.delete(path);
  }
}
