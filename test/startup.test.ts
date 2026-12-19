// `start` checks in order (W5), refusal paths, and the restart cleanup (G8, K26).
import { spawn } from "node:child_process";
import { chmod, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { startCommand, type CommandEnv } from "../src/cli/commands.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { silentLogger } from "../src/lib/log.ts";
import { sleep } from "../src/lib/time.ts";
import { recordLease } from "../src/services/leases.ts";
import { writeOutbox } from "../src/services/outbox.ts";
import { writeEntry } from "../src/services/supervisor/journal.ts";
import { groupAlive, identityOf } from "../src/services/supervisor/processIdentity.ts";
import { checkHealth, CRASH_REASON, startupCleanup } from "../src/usecases/startup.ts";
import { ApiError, TransportError } from "../src/services/ginkgo-client/api.ts";
import { decodeSettings, type ProviderName } from "../src/config/settings.ts";
import { createAdapter } from "../src/services/providers/registry.ts";
import type { Completion } from "../src/services/ginkgo-client/decode.ts";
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
  it("creates settings.yaml from the template when missing (mode 0600) and tells the user to update it", async () => {
    expect(await startCommand(env())).toBe(1);
    expect(out.join()).toContain("created");
    expect(out.join()).toContain("worker.token");
    expect((await stat(home.settings)).mode & 0o777).toBe(0o600);
    expect(parse(await readFile(home.settings, "utf8"))).toMatchObject({
      server: { url: "http://localhost:3000" },
      worker: { token: "", name: "my-worker", workspaces: [], max_agents: 2, providers: ["claude", "codex"], mode: "personal" },
    });
  });

  it("fills missing fields in an existing settings.yaml without overriding existing values", async () => {
    await writeFile(
      home.settings,
      "server:\n  url: http://127.0.0.1:4321\nworker:\n  token: gk_w_token-1\n  name: custom-worker\n  providers:\n    - fixture\n",
      { mode: 0o600 },
    );
    await chmod(home.settings, 0o600);
    expect(await startCommand(env({ env: { PATH: process.env.PATH } }))).toBe(1);
    expect(out.join()).toContain("no provider in worker.providers is usable");
    expect(parse(await readFile(home.settings, "utf8"))).toEqual({
      server: { url: "http://127.0.0.1:4321" },
      worker: {
        token: "gk_w_token-1",
        name: "custom-worker",
        workspaces: [],
        max_agents: 2,
        providers: ["fixture"],
        mode: "personal",
      },
    });
  });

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
    for (const apiVersion of ["2.0", "4.0"]) {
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

const lease = (n: string) => ({
  attempt_id: `0193f000-0000-7000-8000-00000000000${n}`,
  run_id: `0193f000-0000-7000-8000-0000000000r${n}`,
  step_id: "s.plan",
  workflow_version: "v1.0.0",
  claimed_at: "x",
});

const ack = (id: string) => ({
  attempt_id: id,
  status: "CANCELLED" as const,
  step_status: "READY" as const,
  run_status: "RUNNING" as const,
  question_number: null,
});

describe("restart cleanup", () => {
  it("stops journaled provider groups and releases leftover attempts; FAILED/HARNESS only when the release fails", async () => {
    const paths = resolvePaths({ GINKGO_HOME: home.dir });
    const leftover = spawn("/bin/sh", ["-c", "sleep 1000"], { detached: true, stdio: "ignore" });
    leftover.unref();
    await sleep(100);
    const identity = await identityOf(leftover.pid ?? 0);
    if (!identity) throw new Error("no identity");
    await writeEntry(paths.journal, { key: lease("a").attempt_id, label: "claude", group: identity, started_at: new Date().toISOString() });
    // a: released; c: the release is refused → FAILED/HARNESS; d: the lease is gone → dropped.
    for (const n of ["a", "c", "d"]) await recordLease(paths.leases, lease(n));
    // An API 2.0 MERGE lease does not decode any more: it is dropped without any call.
    await mkdir(paths.leases, { recursive: true });
    await writeFile(
      join(paths.leases, "0193f000-0000-7000-8000-00000000000b.json"),
      JSON.stringify({ attempt_id: "0193f000-0000-7000-8000-00000000000b", kind: "MERGE", step_id: null, workflow_version: "v1.0.0", claimed_at: "x" }),
    );
    const releases: { id: string; reason: string }[] = [];
    const completes: { id: string; body: Completion }[] = [];
    const api = {
      release: async (id: string, body: { reason: string }) => {
        releases.push({ id, reason: body.reason });
        if (id === lease("c").attempt_id) throw new ApiError(400, "INVALID_REQUEST", "refused");
        if (id === lease("d").attempt_id) throw new ApiError(409, "LEASE_LOST", "gone");
        return ack(id);
      },
      complete: async (id: string, body: Completion) => {
        completes.push({ id, body });
        return ack(id);
      },
    };
    await startupCleanup(paths, api, silentLogger, { ...DEFAULT_TIMINGS, stopGraceMs: 300, retryDelaysMs: [] });

    expect(groupAlive(identity.pgid)).toBe(false);
    expect(releases.map((r) => r.id).toSorted()).toEqual(["a", "c", "d"].map((n) => lease(n).attempt_id));
    expect(releases.every((r) => r.reason === CRASH_REASON)).toBe(true);
    expect(completes).toEqual([
      {
        id: lease("c").attempt_id,
        body: {
          outcome: "FAILED",
          failure: { cause: "HARNESS", detail: expect.stringContaining(CRASH_REASON) },
          workflow_version: "v1.0.0",
          result_md: "",
        },
      },
    ]);
    expect(await readdir(paths.leases)).toEqual([]);
    expect(await readdir(paths.journal)).toEqual([]);
  });
});

describe("outbox at restart (R-4)", () => {
  it("AC2: delivers a completion a crash left in the outbox, byte for byte, before any leftover lease is released", async () => {
    const paths = resolvePaths({ GINKGO_HOME: home.dir });
    // a: finished and written to the outbox, but the worker crashed before the server answered; e: still running.
    for (const n of ["a", "e"]) await recordLease(paths.leases, lease(n));
    const body: Completion = {
      outcome: "DONE",
      usage: { provider: "claude", model: null, input_tokens: 3, output_tokens: 2, cached_tokens: 0, invocations: 1 },
      workflow_version: "v1.0.0",
      result_md: "# Done\n\nThe original result.\n",
    };
    await writeOutbox(paths.outbox, { kind: "complete", attempt_id: lease("a").attempt_id, body });
    // A release that never reached the server is sent again with its own reason.
    await writeOutbox(paths.outbox, { kind: "release", attempt_id: lease("f").attempt_id, run_id: "r", workflow_version: "v1.0.0", reason: "quota" });
    const calls: { call: string; id: string; raw: string }[] = [];
    const api = {
      release: async (id: string, request: { reason: string }) => {
        calls.push({ call: "release", id, raw: JSON.stringify(request) });
        return ack(id);
      },
      complete: async (id: string, request: Completion) => {
        calls.push({ call: "complete", id, raw: JSON.stringify(request) });
        return ack(id);
      },
    };
    await startupCleanup(paths, api, silentLogger, { ...DEFAULT_TIMINGS, stopGraceMs: 300, retryDelaysMs: [] });

    expect(calls.map((c) => `${c.call}:${c.id}`)).toEqual([
      `complete:${lease("a").attempt_id}`,
      `release:${lease("f").attempt_id}`,
      `release:${lease("e").attempt_id}`,
    ]);
    expect(calls[0]?.raw).toBe(JSON.stringify(body));
    expect(calls[1]?.raw).toBe(JSON.stringify({ reason: "quota" }));
    expect(calls[2]?.raw).toBe(JSON.stringify({ reason: CRASH_REASON }));
    expect(await readdir(paths.outbox)).toEqual([]);
    expect(await readdir(paths.leases)).toEqual([]);
  });

  it("keeps an undelivered completion and its lease for the next start, and never releases that attempt", async () => {
    const paths = resolvePaths({ GINKGO_HOME: home.dir });
    await recordLease(paths.leases, lease("a"));
    await writeOutbox(paths.outbox, {
      kind: "complete",
      attempt_id: lease("a").attempt_id,
      body: { outcome: "DONE", workflow_version: "v1.0.0", result_md: "x" },
    });
    const releases: string[] = [];
    const api = {
      release: async (id: string) => {
        releases.push(id);
        return ack(id);
      },
      complete: async () => {
        throw new TransportError("down");
      },
    };
    await startupCleanup(paths, api, silentLogger, { ...DEFAULT_TIMINGS, stopGraceMs: 300, retryDelaysMs: [] });
    expect(releases).toEqual([]);
    expect(await readdir(paths.outbox)).toEqual([`${lease("a").attempt_id}.json`]);
    expect(await readdir(paths.leases)).toEqual([`${lease("a").attempt_id}.json`]);
  });
});

describe("health check after a release (NG4)", () => {
  it("passes once a provider is usable and the data folder takes a write, and refreshes the providers", async () => {
    const paths = resolvePaths({ GINKGO_HOME: home.dir });
    const settings = decodeSettings({ server: { url: "http://x" }, worker: { token: "gk_w_token-1", name: "w", max_agents: 2, providers: ["fixture"] } });
    const deps = (providerEnv: Record<string, string | undefined>) => ({
      paths,
      log: silentLogger,
      workerVersion: "test",
      makeAdapter: (name: ProviderName) => createAdapter(name, providerEnv),
    });
    const current = { settings, providers: [] };
    await expect(checkHealth(current, deps({}))).rejects.toThrow("no provider in worker.providers is usable");
    const healthy = await checkHealth(current, deps({ GINKGO_FIXTURE_AGENTS: "1" }));
    expect(healthy.providers.map((p) => p.name)).toEqual(["fixture"]);
    expect(await readdir(paths.data)).toEqual([]);
  });
});
