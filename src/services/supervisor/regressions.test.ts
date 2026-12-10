// Review regressions for the supervisor (items 2 and 6).
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sleep } from "../../lib/time.ts";
import { writeEntry } from "./journal.ts";
import { groupAlive, identityOf } from "./processIdentity.ts";
import { reapJournal } from "./reap.ts";
import { runSupervised } from "./supervisor.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ginkgo-supreg-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

describe("supervisor review regressions", () => {
  it("stops at once when the signal aborts before the abort listener is attached (review 2)", async () => {
    const controller = new AbortController();
    const started = Date.now();
    const run = runSupervised(
      { key: "a1", label: "test", executable: "/bin/sh", args: ["-c", "sleep 1000"], cwd: dir, env: { PATH: process.env.PATH ?? "/bin" }, timeoutMs: 8_000 },
      { journalDir: join(dir, "journal"), graceMs: 200, stdoutCap: 1024, stderrCap: 1024, signal: controller.signal },
    );
    controller.abort();
    const capture = await run;
    expect(capture.stopped).toBe("aborted");
    expect(Date.now() - started).toBeLessThan(4_000);
  });

  it("restart cleanup stops a group whose leader is gone but whose members remain (review 6)", async () => {
    const pidFile = join(dir, "orphan");
    const leader = spawn("/bin/sh", ["-c", `sleep 1000 > /dev/null 2>&1 & echo $! > ${pidFile}; sleep 0.5`], { detached: true, stdio: "ignore" });
    leader.unref();
    await sleep(150);
    const identity = await identityOf(leader.pid ?? 0);
    if (!identity) throw new Error("no identity");
    await writeEntry(join(dir, "journal"), { key: "old", label: "claude", group: identity, started_at: new Date().toISOString() });
    while ((await identityOf(identity.pid)) !== null) await sleep(50);
    const orphan = Number((await readFile(pidFile, "utf8")).trim());
    expect(groupAlive(identity.pgid)).toBe(true);
    const report = await reapJournal(join(dir, "journal"), 300);
    expect(report.groups[0]).toMatchObject({ key: "old", result: "stopped", groupExit: "CONFIRMED" });
    expect(groupAlive(identity.pgid)).toBe(false);
    expect(() => process.kill(orphan, 0)).toThrow("ESRCH");
  });
});
