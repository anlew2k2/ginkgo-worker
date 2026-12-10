// What every use case of a running worker shares: the server client, local paths, the live (reloadable)
// settings, usable providers, timings and the logger.
import type { WorkerApi } from "../client/api.ts";
import type { Paths } from "../config/paths.ts";
import type { Settings } from "../config/settings.ts";
import type { Logger } from "../lib/log.ts";
import type { ProviderAdapter } from "../services/providers/types.ts";

export interface Timings {
  /** Heartbeat period while an attempt runs (W8: 60 s). */
  heartbeatMs: number;
  /** Lease length; an attempt whose heartbeats fail this long is abandoned (W8: 5 min). */
  leaseMs: number;
  /** Claim backoff on 204 (W7: 5 s, 1 min, 5 min with jitter). */
  idleBackoffMs: readonly number[];
  /** Waits between retries of transient Git and server failures (K25). */
  retryDelaysMs: readonly number[];
  /** SIGTERM → SIGKILL grace for provider groups. */
  stopGraceMs: number;
  /** Output kept per stream of a provider process. */
  captureBytes: number;
}

export const DEFAULT_TIMINGS: Timings = {
  heartbeatMs: 60_000,
  leaseMs: 5 * 60_000,
  idleBackoffMs: [5_000, 60_000, 300_000],
  retryDelaysMs: [2_000, 5_000, 15_000, 30_000],
  stopGraceMs: 10_000,
  captureBytes: 4 * 1024 * 1024,
};

/** Live state the worker can reload on SIGHUP (W6). */
export interface LiveConfig {
  settings: Settings;
  /** Usable providers in `worker.providers` order. */
  providers: ProviderAdapter[];
}

export type ServerApi = Pick<WorkerApi, "claim" | "input" | "heartbeat" | "intent" | "pendingMerge" | "merged" | "adopt" | "conflict" | "complete">;

export interface WorkerContext {
  api: ServerApi;
  paths: Paths;
  live: () => LiveConfig;
  workflowsUrl: string;
  timings: Timings;
  log: Logger;
  fetchWorkflow?: typeof fetch;
}
