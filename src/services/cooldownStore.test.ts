// Saves of the cooldown file are serialized: a slow earlier save must not land after a later one.
import { describe, expect, it, vi } from "vitest";
import { Cooldowns } from "../domain/cooldown.ts";

const writes = vi.hoisted(() => ({ files: new Map<string, string>(), calls: 0 }));
vi.mock("../lib/files.ts", async (original) => {
  const actual = await original<typeof import("../lib/files.ts")>();
  return {
    ...actual,
    writeAtomic: async (path: string, text: string) => {
      // The first write is slow, the second fast: without ordering, the first would land last.
      const delay = ++writes.calls === 1 ? 50 : 0;
      await new Promise((resolve) => setTimeout(resolve, delay));
      writes.files.set(path, text);
    },
  };
});

const { saveCooldowns } = await import("./cooldownStore.ts");

describe("saveCooldowns", () => {
  it("writes in call order, so the last save's state is the one kept", async () => {
    const cooldowns = new Cooldowns();
    const now = Date.now();
    cooldowns.restore("claude", now + 60_000, now);
    const first = saveCooldowns("/x/cooldowns.json", cooldowns, now);
    cooldowns.restore("codex", now + 60_000, now);
    const second = saveCooldowns("/x/cooldowns.json", cooldowns, now);
    await Promise.all([first, second]);
    expect(Object.keys((JSON.parse(writes.files.get("/x/cooldowns.json") ?? "{}") as { providers: object }).providers)).toEqual(["claude", "codex"]);
  });
});
