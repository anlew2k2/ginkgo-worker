// Starting the worker (W5, G8, K26, W6): checks in order (settings → at least one usable provider → GET /meta
// with the same major API version), then cleanup of what a previous worker process left (provider groups in
// the journal, attempts still leased), and SIGHUP reloads of the reloadable keys. Retention (retention.ts) runs
// right after. Run folders survive a restart: a run continues in them.
import { hasLocalWork } from "../services/runFolder.ts";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { WorkerApi } from "../services/ginkgo-client/api.ts";
import { compareApiVersion } from "../services/ginkgo-client/version.ts";
import type { Paths } from "../config/paths.ts";
import { changedRestartKeys, fingerprint, loadSettings, type Fingerprint, type ProviderName, type Settings } from "../config/settings.ts";
import { syncSettingsFromTemplate } from "../config/settingsTemplate.ts";
import { asRecord, asString, errnoCode } from "../lib/decode.ts";
import { readIfExists, writeAtomic } from "../lib/files.ts";
import type { Logger } from "../lib/log.ts";
import { listLeases, releaseLease } from "../services/leases.ts";
import { probeProviders } from "../services/providers/registry.ts";
import type { ProviderAdapter } from "../services/providers/types.ts";
import { reapJournal } from "../services/supervisor/reap.ts";
import { deliverOutbox, sendRelease, type Sender } from "./delivery.ts";
import type { LiveConfig, Timings } from "./context.ts";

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

/** W5: sync missing settings from template → settings valid → at least one usable provider → GET /meta compatible. */
export async function startupChecks(deps: StartupDeps): Promise<Started> {
  const synced = await syncSettingsFromTemplate(deps.paths.settings).catch((error: unknown) => {
    throw new StartupError(error instanceof Error ? error.message : String(error), { cause: error });
  });
  if (synced.created) {
    deps.log.info("settings.created", { path: deps.paths.settings, added_keys: synced.addedKeys });
  } else if (synced.addedKeys.length > 0) {
    deps.log.info("settings.filled_missing", { path: deps.paths.settings, added_keys: synced.addedKeys });
  }
  const settings = await loadSettings(deps.paths.settings).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    if (synced.created) {
      throw new StartupError(`created ${deps.paths.settings} from template; update it before starting (${message})`, { cause: error });
    }
    throw new StartupError(message, { cause: error });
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

export const CRASH_REASON = "the worker restarted after a crash";

/**
 * G8, amended: stop leftover provider groups; deliver what the outbox still holds (R-4: an attempt that finished is
 * completed with its stored body, never released); then release every other attempt a crashed worker still leased
 * (not counted; the run goes back to the pool). FAILED/HARNESS only when the server refuses the release; a lost lease
 * drops it. Claims are not paused for this: a crash is no sign that this worker cannot run agents.
 */
export async function startupCleanup(paths: Paths, api: Sender["api"], log: Logger, timings: Timings): Promise<void> {
  const reaped = await reapJournal(paths.journal, timings.stopGraceMs);
  for (const group of reaped.groups)
    log.info("startup.provider_group", { attempt_id: group.key, provider: group.label, result: group.result, group_exit: group.groupExit });
  const sender: Sender = { api, log, timings, outbox: paths.outbox };
  const outbox = await deliverOutbox(sender);
  for (const lease of await listLeases(paths.leases)) {
    if (outbox.answered.has(lease.attempt_id)) {
      await releaseLease(paths.leases, lease.attempt_id);
      continue;
    }
    // Still undelivered: the next start tries again; releasing it would throw the finished result away.
    if (outbox.pending.has(lease.attempt_id)) continue;
    const keepHold = await hasLocalWork(paths.runs, lease.run_id).catch(() => false);
    const target = { attemptId: lease.attempt_id, runId: lease.run_id, workflowVersion: lease.workflow_version, keepHold };
    const end = await sendRelease(sender, target, CRASH_REASON);
    log.info("startup.leftover_attempt", { attempt_id: lease.attempt_id, run_id: lease.run_id, end });
    await releaseLease(paths.leases, lease.attempt_id);
  }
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

/**
 * After a release (NG4): at least one configured provider answers its probe again, and the data folder takes a
 * write. Returns the live config with the providers usable now; throws StartupError otherwise.
 */
export async function checkHealth(current: LiveConfig, deps: StartupDeps): Promise<LiveConfig> {
  const providers = await usableProviders(current.settings, deps);
  const probe = join(deps.paths.data, `.health-${process.pid}`);
  try {
    await mkdir(deps.paths.data, { recursive: true });
    await writeAtomic(probe, `${new Date().toISOString()}\n`);
    await rm(probe, { force: true });
  } catch (error) {
    throw new StartupError(`the data folder ${deps.paths.data} cannot be written: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  return { settings: current.settings, providers };
}

/** SIGHUP (W6): reload reloadable keys; refuse restart-only changes and keep the running config on any error. */
export async function reloadLive(current: LiveConfig, deps: StartupDeps): Promise<LiveConfig> {
  const next = await loadSettings(deps.paths.settings);
  const changed = changedRestartKeys(fingerprint(current.settings), fingerprint(next));
  if (changed.length > 0) throw new StartupError(`these keys need a restart: ${changed.join(", ")}`);
  const providers = await usableProviders(next, deps);
  return { settings: next, providers };
}
