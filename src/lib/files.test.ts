// A durable atomic write flushes the temp file before the rename (the outbox relies on it after a crash).
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const events = vi.hoisted(() => ({ log: [] as string[] }));
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        events.log.push(`sync:${String(args[0]).endsWith(".tmp") ? "file" : "folder"}`);
        return sync();
      };
      return handle;
    },
    rename: async (...args: Parameters<typeof actual.rename>) => {
      events.log.push("rename");
      return actual.rename(...args);
    },
  };
});

const { writeAtomic } = await import("./files.ts");

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ginkgo-files-"));
  events.log = [];
});
afterEach(() => rm(dir, { recursive: true, force: true }));

describe("writeAtomic", () => {
  it("with durable, syncs the temp file before the rename and the folder after it", async () => {
    await writeAtomic(join(dir, "a.json"), "{}\n", 0o600, { durable: true });
    expect(events.log).toEqual(["sync:file", "rename", "sync:folder"]);
    expect(await readFile(join(dir, "a.json"), "utf8")).toBe("{}\n");
  });

  it("without durable, only renames", async () => {
    await writeAtomic(join(dir, "b.json"), "{}\n");
    expect(events.log).toEqual(["rename"]);
  });
});
