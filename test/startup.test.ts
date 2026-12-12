// `start` checks in order (W5), refusal paths, and the restart cleanup (G8, K26).
import { spawn } from "node:child_process";
import { mkdir, readdir, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startCommand, type CommandEnv } from "../src/cli/commands.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { silentLogger } from "../src/lib/log.ts";
import { sleep } from "../src/lib/time.ts";
import { recordLease } from "../src/services/leases.ts";
import { writeEntry } from "../src/services/supervisor/journal.ts";
import { groupAlive, identityOf } from "../src/services/supervisor/processIdentity.ts";
import { startupCleanup } from "../src/usecases/startup.ts";
import type { Completion } from "../src/client/decode.ts";
import { DEFAULT_TIMINGS } from "../src/usecases/context.ts";
import { tempHome, writeSettings, type TempHome } from "./helpers/home.ts";
import { FakeServer } from "./helpers/fakeServer.ts";
import { FakeEngine } from "./helpers/fakeEngine.ts";

let home: TempHome;
let out: string[];
const metaOf =
  (apiVersion: string): typeof fetch =>
  async () =>
    Response.json({ api_version: apiVersion, server_commit: "x", workflows_url: "http://w" });

beforeEach(async () => {
  home = await tempHome();
  out = [];
});
afterEach(() => home.cleanup());

function env(extra: Partial<CommandEnv> = {}): CommandEnv {
  return {
    paths: resolvePaths({ GINKGO_HOME: home.dir }),
    log: silentLogger,
    out: (line) => out.push(line),
    env: { ...process.env, GINKGO_FIXTURE_AGENTS: "1" },
    workerVersion: "test",
    ...extra,
  };
}

describe("start checks", () => {
  it("refuses a settings file with the wrong mode", async () => {
    await writeSettings(home, { url: "http://127.0.0.1:1", token: "gk_w_token-1", providers: ["fixture"] }, 0o644);
    expect(await startCommand(env())).toBe(1);
    expect(out.join()).toContain("mode 0600");
  });

  it("refuses when no provider is usable, before contacting the server", async () => {
    await writeSettings(home, { url: "http://127.0.0.1:1", token: "gk_w_token-1", providers: ["fixture"] });
    expect(await startCommand(env({ env: { PATH: process.env.PATH } }))).toBe(1);
    expect(out.join()).toContain("no provider in worker.providers is usable");
  });

  it("refuses an unreachable server and a different major API version", async () => {
    await writeSettings(home, { url: "http://127.0.0.1:1", token: "gk_w_token-1", providers: ["fixture"] });
    expect(await startCommand(env())).toBe(1);
    expect(out.join()).toContain("/api/v1/meta failed");
    for (const apiVersion of ["1.0", "3.0"]) {
      expect(await startCommand(env({ fetch: metaOf(apiVersion) }))).toBe(1);
      expect(out.at(-1)).toContain(`server API ${apiVersion} is not compatible`);
    }
  });

  it("refuses to start while another worker of this home is alive", async () => {
    const server = new FakeServer(() => new FakeEngine([], "", { slug: "s", version: "v1.0.0", hash: "" }), "gk_w_token-1");
    await server.start().catch(() => "");
    try {
      await writeSettings(home, { url: server.url, token: "gk_w_token-1", providers: ["fixture"] });
      const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      await writeFile(join(home.dir, "worker.pid"), `${other.pid}\n`);
      try {
        expect(await startCommand(env())).toBe(1);
        expect(out.join()).toContain("another worker is running");
      } finally {
        other.kill("SIGKILL");
      }
    } finally {
      await server.stop();
    }
  });
});

describe("restart cleanup", () => {
  it("stops journaled provider groups, fails leased STEP attempts with HARNESS, leaves MERGE leases, prunes old data", async () => {
    const paths = resolvePaths({ GINKGO_HOME: home.dir });
    const leftover = spawn("/bin/sh", ["-c", "sleep 1000"], { detached: true, stdio: "ignore" });
    leftover.unref();
    await sleep(100);
    const identity = await identityOf(leftover.pid ?? 0);
    if (!identity) throw new Error("no identity");
    await writeEntry(paths.journal, { key: "0193f000-0000-7000-8000-00000000000a", label: "claude", group: identity, started_at: new Date().toISOString() });
    await recordLease(paths.leases, {
      attempt_id: "0193f000-0000-7000-8000-00000000000a",
      kind: "STEP",
      step_id: "s.plan",
      workflow_version: "v1.0.0",
      claimed_at: "x",
    });
    await recordLease(paths.leases, {
      attempt_id: "0193f000-0000-7000-8000-00000000000b",
      kind: "MERGE",
      step_id: null,
      workflow_version: "v1.0.0",
      claimed_at: "x",
    });
    const old = join(paths.attempts, "old-attempt");
    const fresh = join(paths.attempts, "fresh-attempt");
    await mkdir(old, { recursive: true });
    await mkdir(fresh, { recursive: true });
    const longAgo = new Date(Date.now() - 15 * 24 * 3600 * 1000);
    await utimes(old, longAgo, longAgo);

    const completes: { id: string; body: Completion }[] = [];
    const api = {
      complete: async (id: string, body: Completion) => {
        completes.push({ id, body });
        return { attempt_id: id, status: "FAILED" as const, step_status: "READY" as const, run_status: "RUNNING" as const, question_number: null };
      },
    };
    await startupCleanup(paths, api, silentLogger, { ...DEFAULT_TIMINGS, stopGraceMs: 300 });

    expect(groupAlive(identity.pgid)).toBe(false);
    expect(completes).toEqual([
      {
        id: "0193f000-0000-7000-8000-00000000000a",
        body: {
          outcome: "FAILED",
          failure: { cause: "HARNESS", detail: "the worker restarted while the attempt ran" },
          workflow_version: "v1.0.0",
          result_md: "",
        },
      },
    ]);
    expect(await readdir(paths.leases)).toEqual([]);
    expect(await readdir(paths.journal)).toEqual([]);
    expect(await readdir(paths.attempts)).toEqual(["fresh-attempt"]);
    expect((await stat(fresh)).isDirectory()).toBe(true);
  });
});
