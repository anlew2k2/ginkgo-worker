// R-2 AC1 + AC2 end to end: a cooldown saved before a restart keeps the restarted worker from claiming while every
// provider is still cooling down; once it ends, the worker claims as usual.
import { writeFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolvePaths } from "../src/config/paths.ts";
import { sleep } from "../src/lib/time.ts";
import { FakeEngine } from "./helpers/fakeEngine.ts";
import { FakeServer } from "./helpers/fakeServer.ts";
import { tempHome, writeSettings, type TempHome } from "./helpers/home.ts";
import { fixtureTask, sampleWorkflow, STAGES, startWorker } from "./helpers/loopHarness.ts";

const TOKEN = "gk_w_cooldown-test-token";

let home: TempHome;
let server: FakeServer;
let engine: FakeEngine;

beforeEach(async () => {
  home = await tempHome();
  server = new FakeServer(() => engine, TOKEN);
  await server.start();
  await writeSettings(home, { url: server.url, token: TOKEN, providers: ["fixture"], workspaces: [home.dir] });
});

afterEach(async () => {
  await server.stop();
  await home.cleanup();
});

describe("cooldowns across a restart", () => {
  it("claims nothing until the saved cooldown of the only provider ends", async () => {
    engine = new FakeEngine(STAGES, fixtureTask("steps: {}"), await sampleWorkflow());
    const path = resolvePaths({ GINKGO_HOME: home.dir }).cooldowns;
    await mkdir(dirname(path), { recursive: true });
    const until = Date.now() + 1_500;
    await writeFile(path, JSON.stringify({ providers: { fixture: new Date(until).toISOString(), gone: "2000-01-01T00:00:00Z", bad: 7 } }));
    const worker = startWorker(home);
    await sleep(1_000);
    expect(server.requests.filter((r) => r.path === "/api/v1/claims")).toEqual([]);
    const deadline = Date.now() + 10_000;
    while (server.requests.every((r) => r.path !== "/api/v1/claims") && Date.now() < deadline) await sleep(25);
    expect(server.requests.some((r) => r.path === "/api/v1/claims")).toBe(true);
    expect(Date.now()).toBeGreaterThanOrEqual(until);
    expect(await worker.stop()).toBe(0);
  });
});
