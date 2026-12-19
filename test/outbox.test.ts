// R-4 AC1 end to end: the server goes down right when a step's result is sent, for longer than the old retry window
// (~52 s in production, ~70 ms with the test timings) but shorter than the lease. The result waits in the outbox
// while the heartbeat keeps the lease, and is applied exactly once, byte for byte, when the server is back.
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeEngine } from "./helpers/fakeEngine.ts";
import { FakeServer } from "./helpers/fakeServer.ts";
import { tempHome, writeSettings, type TempHome } from "./helpers/home.ts";
import { sleep } from "../src/lib/time.ts";
import { fixtureTask, runUntilFinished, sampleWorkflow, STAGES, startWorker, TIMINGS } from "./helpers/loopHarness.ts";

const TOKEN = "gk_w_outbox-test-token";
const OUTAGE_MS = 1_500;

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

describe("completion outbox (R-4)", () => {
  it("AC1: delivers a result across a server outage longer than the old retry window, exactly once, with the original body", async () => {
    expect(OUTAGE_MS).toBeGreaterThan(TIMINGS.retryDelaysMs.reduce((a, b) => a + b, 0) * 2);
    expect(OUTAGE_MS).toBeLessThan(TIMINGS.leaseMs - 2 * TIMINGS.heartbeatMs);
    engine = new FakeEngine(STAGES, fixtureTask("steps: {}"), await sampleWorkflow());
    server.completeOutageMs = OUTAGE_MS;
    const outbox = join(home.dir, "data", "outbox");
    const seen = new Set<string>();
    await runUntilFinished(
      home,
      () => engine,
      async () => {
        for (const name of await readdir(outbox).catch(() => [])) seen.add(name);
      },
    );

    expect(engine.status).toBe("DONE");
    const first = engine.completions[0];
    expect(first?.step).toBe("intake.plan");
    expect(first?.body.result_md).toContain("# intake.plan\n\nFixture DONE (attempt 1).");
    // Exactly one completion per step, no lost lease, nothing rejected.
    expect(engine.completions.map((c) => c.step)).toEqual(["intake.plan", "intake.synthesis", "build.plan", "build.synthesis"]);
    expect(engine.steps.every((s) => s.attempts.length === 1 && s.attempts[0]?.status === "DONE")).toBe(true);
    expect(engine.rejected).toEqual([]);
    // The body waited in the outbox and was resent unchanged until the server was back.
    expect(seen.has(`${first?.attempt}.json`)).toBe(true);
    const tries = server.requests.filter((r) => r.path === `/api/v1/attempts/${first?.attempt}/complete`);
    expect(tries.length).toBeGreaterThan(TIMINGS.retryDelaysMs.length + 1);
    // The body the outage refused and the one finally applied are the same bytes.
    const sent = server.completeBodies.filter((b) => b.attempt === first?.attempt).map((b) => b.raw);
    expect(sent.length).toBe(2);
    expect(new Set(sent).size).toBe(1);
    expect(JSON.parse(sent[0] ?? "{}")).toEqual(first?.body);
    expect(await readdir(outbox)).toEqual([]);
  });

  it("B1: gives up on a body the server keeps failing once the lease known at delivery start ends, though heartbeats succeed", async () => {
    engine = new FakeEngine(STAGES, fixtureTask("steps: {}"), await sampleWorkflow());
    server.completeAlwaysFails = true;
    const leaseMs = 800;
    const worker = startWorker(home, { timings: { leaseMs, heartbeatMs: 50 } });
    const completes = () => server.requests.filter((r) => r.path.endsWith("/complete"));
    const heartbeats = () => server.requests.filter((r) => r.path.endsWith("/heartbeat"));
    const deadline = Date.now() + 10_000;
    while (completes().length === 0 && Date.now() < deadline) await sleep(10);
    const firstTry = Date.now();
    // Wait until the heartbeat has stopped: no beat for well over its interval.
    let lastCount = -1;
    while (Date.now() < deadline) {
      await sleep(300);
      const count = heartbeats().length;
      if (count === lastCount) break;
      lastCount = count;
    }
    const gaveUpWithin = Date.now() - firstTry;
    const triesThen = completes().length;
    await sleep(300);
    expect(completes().length).toBe(triesThen);
    expect(gaveUpWithin).toBeLessThan(leaseMs + 1_500);
    const attempt = server.completeBodies[0]?.attempt ?? "";
    expect(await readdir(join(home.dir, "data", "outbox"))).toEqual([`${attempt}.json`]);
    expect(await worker.stop()).toBe(0);
  });
});
