import { describe, expect, it } from "vitest";
import { Cooldowns, DEFAULT_COOLDOWN_MS, MAX_BACKOFF_MS, parseResetTime } from "./cooldown.ts";

const now = new Date(2026, 11, 17, 23, 30, 0);

describe("parseResetTime", () => {
  it("reads Claude Code's reset time, rolling over midnight", () => {
    expect(parseResetTime("You've hit your 5-hour limit · resets 1:10am (Asia/Saigon)", now)).toEqual(new Date(2026, 11, 18, 1, 10));
    expect(parseResetTime("limit · resets 11:45pm", now)).toEqual(new Date(2026, 11, 17, 23, 45));
    expect(parseResetTime("resets 5pm", now)).toEqual(new Date(2026, 11, 18, 17, 0));
  });

  it("reads Codex's retry time with or without a date", () => {
    expect(parseResetTime("usage limit ... or try again at 1:17 AM.", now)).toEqual(new Date(2026, 11, 18, 1, 17));
    expect(parseResetTime("try again at Dec 18th, 2026 1:17 AM.", now)).toEqual(new Date(2026, 11, 18, 1, 17));
  });

  it("reads Antigravity's relative reset", () => {
    expect(parseResetTime("Individual quota reached. Resets in 78h39m2s.", now)).toEqual(new Date(now.getTime() + (78 * 3600 + 39 * 60 + 2) * 1000));
    expect(parseResetTime("Resets in 45m", now)).toEqual(new Date(now.getTime() + 45 * 60_000));
  });

  it("returns null for a message without a time", () => {
    expect(parseResetTime("not logged in", now)).toBeNull();
  });
});

describe("Cooldowns", () => {
  it("keeps a provider out until its reset plus a margin, or the default wait", () => {
    const cooldowns = new Cooldowns();
    const nowMs = now.getTime();
    cooldowns.mark("claude", "resets 1:10am", nowMs);
    expect(cooldowns.until("claude", nowMs)).toBe(new Date(2026, 11, 18, 1, 11).getTime());
    cooldowns.mark("codex", "quota exhausted", nowMs);
    expect(cooldowns.until("codex", nowMs)).toBe(nowMs + DEFAULT_COOLDOWN_MS);
    expect(cooldowns.until("cursor", nowMs)).toBeNull();
    expect(cooldowns.allCoolingUntil(["claude", "codex"], nowMs)).toBe(nowMs + DEFAULT_COOLDOWN_MS);
    expect(cooldowns.allCoolingUntil(["claude", "cursor"], nowMs)).toBeNull();
    expect(cooldowns.until("codex", nowMs + DEFAULT_COOLDOWN_MS)).toBeNull();
  });

  it("doubles the wait without a named reset after each cooldown that ended, up to two hours, until the provider succeeds", () => {
    const cooldowns = new Cooldowns();
    const out = "You're out of usage. Switch to Auto";
    let t = now.getTime();
    const waits: number[] = [];
    for (let i = 0; i < 5; i++) {
      const until = cooldowns.mark("cursor", out, t);
      waits.push(until - t);
      t = until + 1;
    }
    expect(waits).toEqual([DEFAULT_COOLDOWN_MS, 2 * DEFAULT_COOLDOWN_MS, 4 * DEFAULT_COOLDOWN_MS, MAX_BACKOFF_MS, MAX_BACKOFF_MS]);
    cooldowns.succeeded("cursor");
    expect(cooldowns.mark("cursor", out, t) - t).toBe(DEFAULT_COOLDOWN_MS);
  });

  it("does not add to the backoff when attempts launched at the same time answer unavailable together", () => {
    const cooldowns = new Cooldowns();
    const t = now.getTime();
    expect(cooldowns.mark("cursor", "out of usage", t) - t).toBe(DEFAULT_COOLDOWN_MS);
    expect(cooldowns.mark("cursor", "out of usage", t + 200) - (t + 200)).toBe(DEFAULT_COOLDOWN_MS);
    // The next cooldown after this one ended is the second strike, not the third.
    const later = t + DEFAULT_COOLDOWN_MS + 1_000;
    expect(cooldowns.mark("cursor", "out of usage", later) - later).toBe(2 * DEFAULT_COOLDOWN_MS);
  });

  it("restores a saved cooldown that has not ended, and ignores one that ended or lies too far ahead", () => {
    const cooldowns = new Cooldowns();
    const nowMs = now.getTime();
    expect(cooldowns.restore("claude", nowMs + 60_000, nowMs)).toBe(true);
    expect(cooldowns.restore("codex", nowMs - 1, nowMs)).toBe(false);
    expect(cooldowns.restore("cursor", nowMs + 48 * 3600_000, nowMs)).toBe(false);
    expect(cooldowns.active(nowMs)).toEqual({ claude: nowMs + 60_000 });
    expect(cooldowns.active(nowMs + 60_000)).toEqual({});
  });
});
