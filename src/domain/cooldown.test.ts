import { describe, expect, it } from "vitest";
import { Cooldowns, DEFAULT_COOLDOWN_MS, parseResetTime } from "./cooldown.ts";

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
