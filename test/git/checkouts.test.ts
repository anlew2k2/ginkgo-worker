// The in-process cache of the checkout scan (MR11): a hit does not walk the workspaces again; a miss or a stale hit
// scans once more before cloning; clearCheckoutCache forgets everything.
import { mkdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkoutScans, clearCheckoutCache, resolveCheckout } from "../../src/services/git/checkouts.ts";
import { createOrigin, sh, type GitFixture } from "../helpers/git.ts";

let api: GitFixture;
let web: GitFixture;
let workspace: string;
let reposDir: string;

beforeEach(async () => {
  api = await createOrigin();
  web = await createOrigin();
  workspace = join(api.root, "workspace");
  reposDir = join(api.root, "repos");
  await mkdir(workspace, { recursive: true });
  sh(workspace, ["clone", "--quiet", api.origin, join(workspace, "api")]);
  clearCheckoutCache();
});
afterEach(async () => {
  clearCheckoutCache();
  await api.cleanup();
  await web.cleanup();
});

describe("checkout cache (MR11)", () => {
  it("reuses the scan on a hit", async () => {
    const before = checkoutScans();
    expect((await resolveCheckout(api.origin, [workspace], reposDir)).path).toBe(join(workspace, "api"));
    expect((await resolveCheckout(api.origin, [workspace], reposDir)).path).toBe(join(workspace, "api"));
    expect((await resolveCheckout("api", [workspace], reposDir)).path).toBe(join(workspace, "api"));
    expect(checkoutScans() - before).toBe(1);
  });

  it("scans again on a miss and finds a checkout created after the first scan, without cloning", async () => {
    await resolveCheckout(api.origin, [workspace], reposDir);
    sh(workspace, ["clone", "--quiet", web.origin, join(workspace, "web")]);
    const before = checkoutScans();
    const found = await resolveCheckout(web.origin, [workspace], reposDir);
    expect(found).toMatchObject({ path: join(workspace, "web"), cloned: false });
    expect(checkoutScans() - before).toBe(1);
  });

  it("scans again when a cached checkout moved", async () => {
    await resolveCheckout(api.origin, [workspace], reposDir);
    await mkdir(join(workspace, "moved"));
    await rename(join(workspace, "api"), join(workspace, "moved", "api"));
    expect((await resolveCheckout(api.origin, [workspace], reposDir)).path).toBe(join(workspace, "moved", "api"));
  });

  it("clones only after the rescan still misses", async () => {
    const before = checkoutScans();
    const cloned = await resolveCheckout(web.origin, [workspace], reposDir);
    expect(cloned.cloned).toBe(true);
    expect(checkoutScans() - before).toBe(2);
  });

  it("forgets the scan on clearCheckoutCache (SIGHUP with new workspaces)", async () => {
    await resolveCheckout(api.origin, [workspace], reposDir);
    clearCheckoutCache();
    const before = checkoutScans();
    await resolveCheckout(api.origin, [workspace], reposDir);
    expect(checkoutScans() - before).toBe(1);
  });
});
