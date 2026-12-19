// settings.yaml changes reload like SIGHUP (W6): the watch calls back once per change of the file's stamp.
import { utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type FileStamp, watchSettings } from "../src/usecases/settingsWatch.ts";
import { tempHome, type TempHome } from "./helpers/home.ts";

const HOUR = 3_600_000;

function scripted(stamps: (FileStamp | null)[]): (path: string) => Promise<FileStamp | null> {
  let i = 0;
  return () => Promise.resolve(stamps[Math.min(i++, stamps.length - 1)] ?? null);
}

describe("watchSettings", () => {
  it("does not call back while the file is unchanged", async () => {
    let calls = 0;
    const watch = watchSettings("settings.yaml", HOUR, () => calls++, scripted([{ mtimeMs: 1, size: 10 }]));
    await watch.check();
    await watch.check();
    watch.stop();
    expect(calls).toBe(0);
  });

  it("calls back once per change of modification time or size", async () => {
    let calls = 0;
    const stamps = [
      { mtimeMs: 1, size: 10 },
      { mtimeMs: 2, size: 10 },
      { mtimeMs: 2, size: 10 },
      { mtimeMs: 2, size: 11 },
    ];
    const watch = watchSettings("settings.yaml", HOUR, () => calls++, scripted(stamps));
    await watch.check();
    expect(calls).toBe(1);
    await watch.check();
    expect(calls).toBe(1);
    await watch.check();
    watch.stop();
    expect(calls).toBe(2);
  });

  it("ignores a moment when the file cannot be read (an editor replacing it) and keeps the last stamp", async () => {
    let calls = 0;
    const stamps = [{ mtimeMs: 1, size: 10 }, null, { mtimeMs: 1, size: 10 }];
    const watch = watchSettings("settings.yaml", HOUR, () => calls++, scripted(stamps));
    await watch.check();
    await watch.check();
    watch.stop();
    expect(calls).toBe(0);
  });

  it("treats a file that appears after an unreadable start as a change", async () => {
    let calls = 0;
    const watch = watchSettings("settings.yaml", HOUR, () => calls++, scripted([null, { mtimeMs: 5, size: 3 }]));
    await watch.check();
    watch.stop();
    expect(calls).toBe(1);
  });

  describe("on a real file", () => {
    let home: TempHome;
    beforeEach(async () => {
      home = await tempHome();
    });
    afterEach(() => home.cleanup());

    it("sees an edit of settings.yaml", async () => {
      const path = join(home.dir, "settings.yaml");
      await writeFile(path, "a: 1\n");
      await utimes(path, new Date(1_000_000), new Date(1_000_000));
      let calls = 0;
      const watch = watchSettings(path, HOUR, () => calls++);
      await watch.check();
      expect(calls).toBe(0);
      await writeFile(path, "a: 2\n");
      await utimes(path, new Date(2_000_000), new Date(2_000_000));
      await watch.check();
      watch.stop();
      expect(calls).toBe(1);
    });
  });
});
