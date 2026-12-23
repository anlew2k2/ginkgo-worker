// What every use case of a running worker shares: the server client, local paths, the live (reloadable)
// settings, usable providers, timings and the logger.
import type { WorkerApi } from "../services/ginkgo-client/api.ts";
import type { Paths } from "../config/paths.ts";
import type { Settings } from "../config/settings.ts";
import type { Logger } from "../lib/log.ts";
import type { Cooldowns } from "../domain/cooldown.ts";
import type { ProviderAdapter } from "../services/providers/types.ts";

export interface Timings {
  /** Heartbeat period while an attempt runs: 15 s, so a cancel or release stops the agent quickly (W8 lease 5 min). */
  heartbeatMs: number;
  /** Lease length; an attempt whose heartbeats fail this long is abandoned (W8: 5 min). */
  leaseMs: number;
  /** Claim backoff on 204, capped at 30 s so an answered question is picked up soon (5 s, 15 s, 30 s with jitter). */
  idleBackoffMs: readonly number[];
  /** After a release (NG4), waits before each health check while claims are paused; the last one repeats. */
  releaseRecheckMs: readonly number[];
  /** Local data retention runs at start and then this often (NG10: daily). */
  retentionEveryMs: number;
  /** Waits between retries of transient server failures (K25). */
  retryDelaysMs: readonly number[];
  /** SIGTERM → SIGKILL grace for provider groups. */
  stopGraceMs: number;
  /** Output kept per stream of a provider process. */
  captureBytes: number;
  /** How often settings.yaml is checked for changes, which reload it like SIGHUP (W6). */
  settingsCheckMs: number;
}

export const DEFAULT_TIMINGS: Timings = {
  heartbeatMs: 15_000,
  leaseMs: 5 * 60_000,
  idleBackoffMs: [5_000, 15_000, 30_000],
  releaseRecheckMs: [60_000, 300_000, 900_000],
  retentionEveryMs: 24 * 60 * 60_000,
  retryDelaysMs: [2_000, 5_000, 15_000, 30_000],
  stopGraceMs: 10_000,
  captureBytes: 4 * 1024 * 1024,
  settingsCheckMs: 30_000,
};

/** Live state the worker can reload on SIGHUP (W6). */
export interface LiveConfig {
  settings: Settings;
  /** Usable providers in `worker.providers` order. */
  providers: ProviderAdapter[];
}

export type ServerApi = Pick<WorkerApi, "claim" | "input" | "heartbeat" | "complete" | "release" | "runStatuses">;

export interface WorkerContext {
  api: ServerApi;
  paths: Paths;
  live: () => LiveConfig;
  workflowsUrl: string;
  /**
   * After a release: probe the configured providers again and check the local data folder; resolves when the
   * worker can run agents again (refreshing the usable providers), throws with the reason otherwise.
   */
  checkHealth: () => Promise<void>;
  timings: Timings;
  log: Logger;
  /** Providers out of use until a reset they named (quota exhausted); absent in tests that do not need it. */
  cooldowns?: Cooldowns;
  fetchWorkflow?: typeof fetch;
}
