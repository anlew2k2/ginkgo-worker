// Provider cooldowns: a provider that reported itself unavailable (quota exhausted, usage limit) stays out of use
// until the reset time it named, or a default wait. Without this, a released run came straight back after the
// one-minute health check — which only probes `<cli> --version` — and a worker whose providers were all over quota
// claimed and released each of its six runs about every 70 seconds for almost two hours (90 attempts per run).

/** Wait when the provider names no reset time, the first time. */
export const DEFAULT_COOLDOWN_MS = 15 * 60_000;
/**
 * Longest wait without a named reset. Each further unavailable answer after a cooldown ended, with no success in
 * between, doubles the wait up to this (15, 30, 60, 120 min): Cursor's "out of usage" names no reset and lasts until
 * the plan renews, and a 15-minute retry cost every attempt a failed launch (36 times in two days).
 */
export const MAX_BACKOFF_MS = 2 * 60 * 60_000;
/** A parsed reset further away than this is treated as a misread. */
const MAX_COOLDOWN_MS = 24 * 60 * 60_000;
/** Margin after a named reset, since providers round it. */
const MARGIN_MS = 60_000;

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

function at(base: Date, hour12: number, minute: number, meridiem: string): Date {
  const hour = (hour12 % 12) + (meridiem.toLowerCase() === "pm" ? 12 : 0);
  const date = new Date(base);
  date.setHours(hour, minute, 0, 0);
  return date;
}

/**
 * The reset time a provider's message names, in the worker's local time zone (the CLIs print local times):
 * Claude Code "resets 1:10am", Codex "try again at 1:17 AM" or "try again at Dec 18th, 2026 1:17 AM", Antigravity
 * "Resets in 78h39m2s". Null otherwise.
 */
export function parseResetTime(detail: string, now: Date): Date | null {
  // Antigravity: "Resets in 78h39m2s."
  const relative = /resets? in (?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?/i.exec(detail);
  if (relative && (relative[1] ?? relative[2] ?? relative[3]) !== undefined) {
    const seconds = Number(relative[1] ?? 0) * 3600 + Number(relative[2] ?? 0) * 60 + Number(relative[3] ?? 0);
    return new Date(now.getTime() + seconds * 1000);
  }
  const dated = /try again at ([A-Za-z]{3})[a-z]* (\d{1,2})(?:st|nd|rd|th)?,? (\d{4}),? (\d{1,2}):(\d{2})\s*(am|pm)/i.exec(detail);
  if (dated) {
    const month = MONTHS.indexOf((dated[1] ?? "").toLowerCase());
    if (month === -1) return null;
    const day = new Date(Number(dated[3]), month, Number(dated[2]));
    return at(day, Number(dated[4]), Number(dated[5]), dated[6] ?? "am");
  }
  const timed = /(?:resets|try again at)\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)/i.exec(detail);
  if (!timed) return null;
  const today = at(now, Number(timed[1]), Number(timed[2] ?? "0"), timed[3] ?? "am");
  return today.getTime() > now.getTime() ? today : new Date(today.getTime() + 24 * 60 * 60_000);
}

export class Cooldowns {
  readonly #until = new Map<string, number>();
  /** Cooldowns without a named reset since the provider last succeeded, for the backoff. */
  readonly #strikes = new Map<string, number>();

  /**
   * Keep `provider` out of use until the reset its message names (plus a margin), or a backoff wait. An answer while
   * the provider is already cooling (another attempt launched it at the same time) does not add to the backoff.
   */
  mark(provider: string, detail: string, nowMs: number = Date.now()): number {
    const reset = parseResetTime(detail, new Date(nowMs));
    const wait = reset === null ? this.#backoff(provider, nowMs) : reset.getTime() - nowMs + MARGIN_MS;
    const until = nowMs + Math.min(Math.max(wait, MARGIN_MS), MAX_COOLDOWN_MS);
    this.#until.set(provider, Math.max(until, this.#until.get(provider) ?? 0));
    return until;
  }

  #backoff(provider: string, nowMs: number): number {
    const strikes = this.#strikes.get(provider) ?? 0;
    const counted = this.until(provider, nowMs) === null ? strikes + 1 : Math.max(strikes, 1);
    this.#strikes.set(provider, counted);
    return Math.min(DEFAULT_COOLDOWN_MS * 2 ** (counted - 1), MAX_BACKOFF_MS);
  }

  /** The provider ran: the next unavailable answer starts the backoff again from the default wait. */
  succeeded(provider: string): void {
    this.#strikes.delete(provider);
  }

  /** When `provider` may run again; null when it may run now. */
  until(provider: string, nowMs: number = Date.now()): number | null {
    const until = this.#until.get(provider);
    if (until === undefined || until <= nowMs) return null;
    return until;
  }

  /** The cooldowns that have not ended, by provider, for saving across restarts. */
  active(nowMs: number = Date.now()): Record<string, number> {
    const active: Record<string, number> = {};
    for (const [provider, until] of this.#until) if (until > nowMs) active[provider] = until;
    return active;
  }

  /**
   * Take back a saved cooldown. One that already ended, or that ends further away than any cooldown this class
   * sets (a misread or a changed clock), is ignored; returns whether it was taken.
   */
  restore(provider: string, until: number, nowMs: number = Date.now()): boolean {
    if (!Number.isFinite(until) || until <= nowMs || until > nowMs + MAX_COOLDOWN_MS) return false;
    this.#until.set(provider, Math.max(until, this.#until.get(provider) ?? 0));
    return true;
  }

  /** The earliest time one of `providers` may run again; null when one may run now (or the list is empty). */
  allCoolingUntil(providers: readonly string[], nowMs: number = Date.now()): number | null {
    if (providers.length === 0) return null;
    let earliest = Number.POSITIVE_INFINITY;
    for (const provider of providers) {
      const until = this.until(provider, nowMs);
      if (until === null) return null;
      earliest = Math.min(earliest, until);
    }
    return earliest;
  }
}
