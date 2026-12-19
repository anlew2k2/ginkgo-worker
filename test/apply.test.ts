// `apply` and SIGHUP reloads (W6).
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyCommand, startCommand, type CommandEnv } from "../src/cli/commands.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { decodeSettings, fingerprint } from "../src/config/settings.ts";
import { createLogger, silentLogger } from "../src/lib/log.ts";
import { sleep } from "../src/lib/time.ts";
import { FakeServer } from "./helpers/fakeServer.ts";
import { tempHome, writeSettings, type TempHome } from "./helpers/home.ts";

let home: TempHome;
let out: string[];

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

/** A process standing in for a running worker: records SIGHUP in a file. */
async function fakeWorker(): Promise<{ pid: number; hups: () => Promise<string>; stop: () => void }> {
  const marker = join(home.dir, "hup");
  const child = spawn(
    process.execPath,
    ["-e", `process.on("SIGHUP", () => require("fs").appendFileSync(${JSON.stringify(marker)}, "hup\\n")); setInterval(() => {}, 1000);`],
    { stdio: "ignore" },
  );
  await sleep(300);
  const pid = child.pid ?? 0;
  await writeFile(join(home.dir, "worker.pid"), `${pid}\n`);
  return { pid, hups: () => readFile(marker, "utf8").catch(() => ""), stop: () => child.kill("SIGKILL") };
}

describe("apply", () => {
  it("refuses invalid settings and sends nothing", async () => {
    await writeSettings(home, { url: "http://localhost:1", token: "gk_w_token-1", providers: [] });
    const worker = await fakeWorker();
    try {
      expect(await applyCommand(env())).toBe(1);
      expect(out.join()).toContain("invalid settings");
      expect(await worker.hups()).toBe("");
    } finally {
      worker.stop();
    }
  });

  it("refuses when no worker is running", async () => {
    await writeSettings(home, { url: "http://localhost:1", token: "gk_w_token-1", providers: ["fixture"] });
    expect(await applyCommand(env())).toBe(1);
    expect(out.join()).toContain("no running worker");
  });

  it("refuses restart-only keys by name, otherwise sends SIGHUP", async () => {
    await writeSettings(home, { url: "http://localhost:1", token: "gk_w_token-1", providers: ["fixture"] });
    const worker = await fakeWorker();
    try {
      const running = decodeSettings({
        server: { url: "http://localhost:2" },
        worker: { token: "gk_w_token-1", name: "w", max_agents: 2, providers: ["fixture"] },
      });
      const paths = resolvePaths({ GINKGO_HOME: home.dir });
      await import("node:fs/promises").then((fs) => fs.mkdir(paths.data, { recursive: true }));
      await writeFile(paths.fingerprint, JSON.stringify({ pid: worker.pid, ...fingerprint(running) }));
      expect(await applyCommand(env())).toBe(1);
      expect(out.at(-1)).toContain("refused: server.url");
      expect(await worker.hups()).toBe("");

      await writeSettings(home, { url: "http://localhost:2", token: "gk_w_token-1", providers: ["fixture"], mode: "personal" });
      expect(await applyCommand(env())).toBe(0);
      await sleep(200);
      expect(await worker.hups()).toBe("hup\n");
    } finally {
      worker.stop();
    }
  });
});

describe("SIGHUP reload in a running worker", () => {
  it("reloads reloadable keys and refuses restart-only changes", async () => {
    const server = new FakeServer(() => {
      throw new Error("no engine");
    }, "gk_w_token-1");
    await server.start();
    const lines: string[] = [];
    const signals = new EventEmitter();
    try {
      await writeSettings(home, { url: server.url, token: "gk_w_token-1", providers: ["fixture"] });
      const worker = startCommand(
        env({
          log: createLogger("info", (line) => lines.push(line)),
          signals,
          timings: {
            heartbeatMs: 100,
            leaseMs: 1_000,
            idleBackoffMs: [20],
            releaseRecheckMs: [20],
            retentionEveryMs: 3_600_000,
            settingsCheckMs: 3_600_000,
            retryDelaysMs: [],
            stopGraceMs: 100,
            captureBytes: 1024,
          },
        }),
      );
      while (!lines.some((l) => l.includes("worker.started"))) await sleep(20);
      await writeSettings(home, { url: server.url, token: "gk_w_token-1", providers: ["fixture"], mode: "personal" });
      signals.emit("SIGHUP");
      while (!lines.some((l) => l.includes("settings.reloaded"))) await sleep(20);
      expect(lines.find((l) => l.includes("settings.reloaded"))).toContain('"mode":"personal"');
      await writeSettings(home, { url: "http://localhost:9", token: "gk_w_token-1", providers: ["fixture"] });
      signals.emit("SIGHUP");
      while (!lines.some((l) => l.includes("settings.reload_refused"))) await sleep(20);
      expect(lines.find((l) => l.includes("settings.reload_refused"))).toContain("server.url");
      signals.emit("SIGINT");
      expect(await worker).toBe(0);
    } finally {
      await server.stop();
    }
  });
});
