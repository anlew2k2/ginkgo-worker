import { spawn } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sleep } from "../../lib/time.ts";
import { writeEntry } from "./journal.ts";
import { groupAlive, identityOf } from "./processIdentity.ts";
import { reapJournal } from "./reap.ts";
import { runSupervised, type SupervisedSpec } from "./supervisor.ts";

let dir: string;
let journal: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ginkgo-sup-"));
  journal = join(dir, "journal");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function pidsIn(path: string): Promise<number[]> {
  for (let i = 0; i < 100; i++) {
    const text = await readFile(path, "utf8").catch(() => "");
    const pids = text.split(/\s+/).filter(Boolean).map(Number);
    if (pids.length > 0) return pids;
    await sleep(20);
  }
  throw new Error(`no pids written to ${path}`);
}

function sh(script: string, timeoutMs = 10_000): SupervisedSpec {
  return {
    key: "attempt-1",
    label: "test",
    executable: "/bin/sh",
    args: ["-c", script],
    cwd: dir,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    timeoutMs,
  };
}

const options = () => ({ journalDir: journal, graceMs: 300, stdoutCap: 1024, stderrCap: 1024 });

describe("supervisor", () => {
  it("captures output and exit code of a provider that ends on its own", async () => {
    const capture = await runSupervised(sh("echo out; echo err >&2; exit 3"), options());
    expect(capture).toMatchObject({ exitCode: 3, stdout: "out\n", stderr: "err\n", stopped: null, groupExit: "CONFIRMED", spawnError: null });
    expect(await readdir(journal)).toEqual([]);
  });

  it("journals the group while the provider runs and removes the entry afterwards", async () => {
    const run = runSupervised(sh("sleep 0.5"), options());
    await sleep(200);
    const names = await readdir(journal);
    expect(names).toEqual(["attempt-1.json"]);
    const entry: unknown = JSON.parse(await readFile(join(journal, "attempt-1.json"), "utf8"));
    expect(entry).toMatchObject({ key: "attempt-1", label: "test" });
    await run;
    expect(await readdir(journal)).toEqual([]);
  });

  it("stops the whole group, grandchildren included, on timeout", async () => {
    const pidFile = join(dir, "pids");
    const capture = await runSupervised(sh(`sleep 1000 & echo $! > ${pidFile}; sleep 1000 & echo $! >> ${pidFile}; wait`, 400), options());
    const pids = await pidsIn(pidFile);
    expect(capture.stopped).toBe("timeout");
    expect(capture.groupExit).toBe("CONFIRMED");
    expect(pids.length).toBe(2);
    for (const pid of pids) expect(alive(pid)).toBe(false);
  });

  it("escalates to SIGKILL when the group ignores SIGTERM", async () => {
    const pidFile = join(dir, "pids");
    const started = Date.now();
    const capture = await runSupervised(sh(`trap '' TERM; sleep 1000 & echo $! > ${pidFile}; while true; do sleep 0.05; done`, 300), options());
    const [grandchild] = await pidsIn(pidFile);
    expect(capture.stopped).toBe("timeout");
    expect(capture.signal).toBe("SIGKILL");
    expect(capture.groupExit).toBe("CONFIRMED");
    expect(Date.now() - started).toBeGreaterThanOrEqual(550);
    expect(grandchild !== undefined && alive(grandchild)).toBe(false);
  });

  it("stops members that outlive a leader that exited on its own", async () => {
    const pidFile = join(dir, "pids");
    const capture = await runSupervised(sh(`sleep 1000 > /dev/null 2>&1 & echo $! > ${pidFile}; exit 0`), options());
    const [orphan] = await pidsIn(pidFile);
    expect(capture.exitCode).toBe(0);
    expect(capture.stopped).toBeNull();
    expect(orphan !== undefined && alive(orphan)).toBe(false);
  });

  it("stops the group when the signal aborts", async () => {
    const controller = new AbortController();
    const run = runSupervised(sh("sleep 1000"), { ...options(), signal: controller.signal });
    await sleep(200);
    controller.abort();
    const capture = await run;
    expect(capture.stopped).toBe("aborted");
    expect(capture.groupExit).toBe("CONFIRMED");
  });

  it("reports a missing executable without running anything", async () => {
    const capture = await runSupervised({ ...sh(""), executable: "ginkgo-no-such-binary-xyz", args: [] }, options());
    expect(capture.spawnError).toContain("not found");
    expect(capture.exitCode).toBe(127);
  });

  it("bounds captured output, keeping head and tail", async () => {
    const capture = await runSupervised(sh("i=0; while [ $i -lt 400 ]; do echo line-$i; i=$((i+1)); done"), options());
    expect(capture.stdoutTruncated).toBe(true);
    expect(capture.stdout.startsWith("line-0\n")).toBe(true);
    expect(capture.stdout).toContain("bytes of output omitted");
    expect(capture.stdout.trimEnd().endsWith("line-399")).toBe(true);
  });
});

describe("journal recovery", () => {
  it("stops a journaled group left by an earlier worker, grandchildren included", async () => {
    const pidFile = join(dir, "pids");
    const leftover = spawn("/bin/sh", ["-c", `sleep 1000 & echo $! > ${pidFile}; wait`], { detached: true, stdio: "ignore" });
    leftover.unref();
    const pid = leftover.pid ?? 0;
    const [grandchild] = await pidsIn(pidFile);
    const identity = await identityOf(pid);
    expect(identity?.pgid).toBe(pid);
    if (!identity) throw new Error("no identity");
    await writeEntry(journal, { key: "old-attempt", label: "claude", group: identity, started_at: new Date().toISOString() });
    const report = await reapJournal(journal, 300);
    expect(report.groups).toEqual([{ key: "old-attempt", label: "claude", result: "stopped", groupExit: "CONFIRMED" }]);
    expect(groupAlive(pid)).toBe(false);
    expect(grandchild !== undefined && alive(grandchild)).toBe(false);
    expect(await readdir(journal)).toEqual([]);
  });

  it("never signals a group whose leader does not match the journal (recycled pid)", async () => {
    const other = spawn("/bin/sh", ["-c", "sleep 1000"], { detached: true, stdio: "ignore" });
    other.unref();
    const pid = other.pid ?? 0;
    await sleep(100);
    const identity = await identityOf(pid);
    if (!identity) throw new Error("no identity");
    try {
      await writeEntry(journal, {
        key: "stale",
        label: "codex",
        group: { ...identity, start: "Thu Jan  1 00:00:00 1970" },
        started_at: new Date().toISOString(),
      });
      const report = await reapJournal(journal, 300);
      expect(report.groups[0]?.result).toBe("unverified");
      expect(groupAlive(pid)).toBe(true);
      expect(await readdir(journal)).toEqual([]);
    } finally {
      process.kill(-pid, "SIGKILL");
    }
  });

  it("drops entries of groups that are already gone and corrupt files", async () => {
    await writeEntry(journal, { key: "gone", label: "claude", group: { pid: 999_999, pgid: 999_999, start: "x" }, started_at: new Date().toISOString() });
    await import("node:fs/promises").then((fs) => fs.writeFile(join(journal, "bad.json"), "{not json"));
    const report = await reapJournal(journal, 100);
    expect(report.groups).toEqual([{ key: "gone", label: "claude", result: "gone", groupExit: "CONFIRMED" }]);
    expect(report.corrupt.length).toBe(1);
    expect(await readdir(journal)).toEqual([]);
  });
});
