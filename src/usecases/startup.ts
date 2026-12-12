// Starting the worker (W5, G8, K26, W6): checks in order (settings → at least one usable provider → GET /meta
// with the same major API version), then cleanup of what a previous worker process left (provider groups in
// the journal, attempts still leased), data retention, and SIGHUP reloads of the reloadable keys.
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { WorkerApi } from "../client/api.ts";
import { compareApiVersion } from "../client/version.ts";
import type { Paths } from "../config/paths.ts";
import { changedRestartKeys, fingerprint, loadSettings, type Fingerprint, type ProviderName, type Settings } from "../config/settings.ts";
import { asRecord, asString, errnoCode } from "../lib/decode.ts";
import { readIfExists, writeAtomic } from "../lib/files.ts";
import type { Logger } from "../lib/log.ts";
import { clearCheckoutCache } from "../services/git/checkouts.ts";
import { removeWorktree, worktreeCheckout } from "../services/git/repo.ts";
import { listLeases, releaseLease } from "../services/leases.ts";
import { probeProviders } from "../services/providers/registry.ts";
import type { ProviderAdapter } from "../services/providers/types.ts";
import { pruneOlderThan, RETENTION_MS } from "../services/retention.ts";
import { reapJournal } from "../services/supervisor/reap.ts";
import type { LiveConfig, ServerApi, Timings } from "./context.ts";

export class StartupError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "StartupError";
  }
}

export interface StartupDeps {
  paths: Paths;
  log: Logger;
  workerVersion: string;
  makeAdapter: (name: ProviderName) => ProviderAdapter;
  fetch?: typeof fetch;
}

export interface Started {
  live: LiveConfig;
  api: WorkerApi;
  workflowsUrl: string;
}

async function usableProviders(settings: Settings, deps: StartupDeps): Promise<ProviderAdapter[]> {
  const report = await probeProviders(settings.worker.providers, deps.makeAdapter);
  for (const p of report.usable) deps.log.info("provider.usable", { provider: p.adapter.name, version: p.version });
  for (const p of report.unusable) deps.log.warn("provider.unusable", { provider: p.name, reason: p.reason });
  if (report.usable.length === 0)
    throw new StartupError(`no provider in worker.providers is usable on this machine (${report.unusable.map((u) => `${u.name}: ${u.reason}`).join("; ")})`);
  return report.usable.map((p) => p.adapter);
}

/** W5: settings valid → at least one usable provider → GET /meta compatible. */
export async function startupChecks(deps: StartupDeps): Promise<Started> {
  const settings = await loadSettings(deps.paths.settings).catch((error: unknown) => {
    throw new StartupError(error instanceof Error ? error.message : String(error), { cause: error });
  });
  const providers = await usableProviders(settings, deps);
  const api = new WorkerApi({
    baseUrl: settings.server.url,
    token: settings.worker.token,
    workerVersion: deps.workerVersion,
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
  });
  const meta = await api.meta().catch((error: unknown) => {
    throw new StartupError(`GET ${settings.server.url}/api/v1/meta failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  });
  const compatibility = compareApiVersion(meta.api_version);
  if (!compatibility.ok) throw new StartupError(compatibility.reason);
  if (compatibility.warning) deps.log.warn("server.version", { warning: compatibility.warning, server_commit: meta.server_commit });
  return { live: { settings, providers }, api, workflowsUrl: meta.workflows_url };
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errnoCode(error) === "EPERM";
  }
}

export async function readPid(path: string): Promise<number | null> {
  const text = await readIfExists(path);
  const pid = text === null ? NaN : Number(text.trim());
  return Number.isSafeInteger(pid) && pid > 1 ? pid : null;
}

/** Refuse when another worker of this home is alive; otherwise write our pid. */
export async function claimPidFile(path: string): Promise<void> {
  const pid = await readPid(path);
  if (pid !== null && pid !== process.pid && processAlive(pid)) throw new StartupError(`another worker is running with pid ${pid} (${path})`);
  await writeAtomic(path, `${process.pid}\n`, 0o644);
}

export async function releasePidFile(path: string): Promise<void> {
  if ((await readPid(path)) === process.pid) await rm(path, { force: true });
}

/** G8 and K26: stop leftover provider groups, fail attempts still leased, prune old local data. */
export async function startupCleanup(paths: Paths, api: Pick<ServerApi, "complete">, log: Logger, timings: Timings): Promise<void> {
  const reaped = await reapJournal(paths.journal, timings.stopGraceMs);
  for (const group of reaped.groups)
    log.info("startup.provider_group", { attempt_id: group.key, provider: group.label, result: group.result, group_exit: group.groupExit });
  for (const lease of await listLeases(paths.leases)) {
    if (lease.kind === "STEP") {
      const body = {
        outcome: "FAILED" as const,
        failure: { cause: "HARNESS" as const, detail: "the worker restarted while the attempt ran" },
        workflow_version: lease.workflow_version,
        result_md: "",
      };
      await api.complete(lease.attempt_id, body).then(
        () => log.info("startup.attempt_failed", { attempt_id: lease.attempt_id }),
        (error: unknown) => log.warn("startup.attempt_complete_failed", { attempt_id: lease.attempt_id, error }),
      );
    }
    await releaseLease(paths.leases, lease.attempt_id);
  }
  const worktrees = await removeLeftoverWorktrees(paths.worktrees);
  if (worktrees > 0) log.info("startup.worktrees_removed", { count: worktrees });
  const removed = await pruneOlderThan(paths.attempts, RETENTION_MS);
  if (removed.length > 0) log.info("startup.retention", { dir: paths.attempts, removed: removed.length });
}

/** Unregister `path` from its checkout when it is a linked worktree; false when it is not one. */
async function unregisterWorktree(path: string): Promise<boolean> {
  const checkout = await worktreeCheckout(path);
  if (checkout === null) return false;
  await removeWorktree(checkout, path).catch(() => undefined);
  return true;
}

async function childNames(dir: string): Promise<string[]> {
  return readdir(dir).catch(() => []);
}

/**
 * Nothing runs yet at startup (the pid file excludes a second worker), so every engine worktree is a leftover of
 * a crashed or interrupted attempt: unregister it from its checkout (freeing its `ginkgo/...` branch), delete it.
 * A read-only step's folder holds one worktree per repository (MR8); those are unregistered too.
 */
export async function removeLeftoverWorktrees(dir: string): Promise<number> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return 0;
    throw new Error(`cannot read ${dir}`, { cause: error });
  }
  for (const name of names) {
    const path = join(dir, name);
    if (!(await unregisterWorktree(path))) for (const child of await childNames(path)) await unregisterWorktree(join(path, child));
    await rm(path, { recursive: true, force: true });
  }
  return names.length;
}

export async function writeFingerprint(paths: Paths, settings: Settings): Promise<void> {
  await writeAtomic(paths.fingerprint, `${JSON.stringify({ pid: process.pid, ...fingerprint(settings) })}\n`);
}

export async function readFingerprint(path: string): Promise<{ pid: number; fingerprint: Fingerprint } | null> {
  const text = await readIfExists(path);
  if (text === null) return null;
  const r = asRecord(JSON.parse(text), "fingerprint");
  return {
    pid: Number(r.pid),
    fingerprint: { "server.url": asString(r["server.url"], "server.url"), "worker.token": asString(r["worker.token"], "worker.token") },
  };
}

/** SIGHUP (W6): reload reloadable keys; refuse restart-only changes and keep the running config on any error. */
export async function reloadLive(current: LiveConfig, deps: StartupDeps): Promise<LiveConfig> {
  const next = await loadSettings(deps.paths.settings);
  const changed = changedRestartKeys(fingerprint(current.settings), fingerprint(next));
  if (changed.length > 0) throw new StartupError(`these keys need a restart: ${changed.join(", ")}`);
  const providers = await usableProviders(next, deps);
  if (JSON.stringify(next.worker.workspaces) !== JSON.stringify(current.settings.worker.workspaces)) clearCheckoutCache();
  return { settings: next, providers };
}
