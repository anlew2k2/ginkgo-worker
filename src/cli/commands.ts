// The three commands (W3, W6): `start`, `path`, `apply`.
import { Cooldowns } from "../domain/cooldown.ts";
import type { Paths } from "../config/paths.ts";
import { changedRestartKeys, fingerprint, loadSettings } from "../config/settings.ts";
import type { Logger } from "../lib/log.ts";
import { loadCooldowns } from "../services/cooldownStore.ts";
import { createAdapter } from "../services/providers/registry.ts";
import { DEFAULT_TIMINGS, type LiveConfig, type Timings, type WorkerContext } from "../usecases/context.ts";
import { pullLoop } from "../usecases/pullLoop.ts";
import { pruneLocalData, scheduleRetention } from "../usecases/retention.ts";
import { watchSettings } from "../usecases/settingsWatch.ts";
import {
  claimPidFile,
  readFingerprint,
  readPid,
  releasePidFile,
  checkHealth,
  reloadLive,
  startupChecks,
  startupCleanup,
  writeFingerprint,
  type StartupDeps,
} from "../usecases/startup.ts";

export interface CommandEnv {
  paths: Paths;
  log: Logger;
  out: (line: string) => void;
  env: Record<string, string | undefined>;
  workerVersion: string;
  timings?: Timings;
  fetch?: typeof fetch;
  /** Process signals; tests pass their own emitter. */
  signals?: NodeJS.EventEmitter;
}

export function pathCommand(env: CommandEnv): number {
  env.out(env.paths.settings);
  return 0;
}

/** Validate settings.yaml and signal the running worker; restart-only changes are refused by name. */
export async function applyCommand(env: CommandEnv): Promise<number> {
  let settings;
  try {
    settings = await loadSettings(env.paths.settings);
  } catch (error) {
    env.out(`invalid settings: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  const pid = await readPid(env.paths.pid);
  if (pid === null) {
    env.out(`no running worker (${env.paths.pid} not found)`);
    return 1;
  }
  const running = await readFingerprint(env.paths.fingerprint).catch(() => null);
  if (running && running.pid === pid) {
    const changed = changedRestartKeys(running.fingerprint, fingerprint(settings));
    if (changed.length > 0) {
      env.out(`refused: ${changed.join(", ")} cannot change while the worker runs; restart it with \`ginkgo-worker start\``);
      return 1;
    }
  }
  try {
    process.kill(pid, "SIGHUP");
  } catch (error) {
    env.out(`cannot signal worker pid ${pid}: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  env.out(`settings applied: sent SIGHUP to worker pid ${pid}`);
  return 0;
}

/** Ask the running worker to drain: claim nothing new, let running attempts finish, then exit (SIGUSR2). */
export async function drainCommand(env: CommandEnv): Promise<number> {
  const pid = await readPid(env.paths.pid);
  if (pid === null) {
    env.out(`no running worker (${env.paths.pid} not found)`);
    return 1;
  }
  try {
    process.kill(pid, "SIGUSR2");
  } catch (error) {
    env.out(`cannot signal worker pid ${pid}: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  env.out(`draining: sent SIGUSR2 to worker pid ${pid}; it exits when its running attempts finish`);
  return 0;
}

/** Startup checks, cleanup, then the pull loop until SIGINT or SIGTERM, or until drained (SIGUSR2). */
export async function startCommand(env: CommandEnv): Promise<number> {
  const timings = env.timings ?? DEFAULT_TIMINGS;
  const signals = env.signals ?? process;
  const deps: StartupDeps = {
    paths: env.paths,
    log: env.log,
    workerVersion: env.workerVersion,
    makeAdapter: (name) => createAdapter(name, env.env),
    ...(env.fetch ? { fetch: env.fetch } : {}),
  };
  let started;
  try {
    started = await startupChecks(deps);
    await claimPidFile(env.paths.pid);
  } catch (error) {
    env.out(`ginkgo-worker cannot start: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  let live: LiveConfig = started.live;
  const shutdown = new AbortController();
  const onStop = (signal: string) => {
    env.log.info("worker.stopping", { signal });
    shutdown.abort();
  };
  const drain = new AbortController();
  const onDrain = () => {
    env.log.info("worker.draining", { reason: "SIGUSR2: no new claims; running attempts finish, then the worker exits" });
    drain.abort();
  };
  const onTerm = () => onStop("SIGTERM");
  const onInt = () => onStop("SIGINT");
  const reload = (trigger: "SIGHUP" | "file") => {
    reloadLive(live, deps).then(
      (next) => {
        live = next;
        env.log.info("settings.reloaded", {
          trigger,
          providers: next.providers.map((p) => p.name),
          mode: next.settings.worker.mode,
          max_agents: next.settings.worker.max_agents,
          workspaces: next.settings.worker.workspaces.length,
        });
      },
      (error: unknown) => env.log.error("settings.reload_refused", { trigger, error }),
    );
  };
  const onHup = () => reload("SIGHUP");
  signals.on("SIGTERM", onTerm);
  signals.on("SIGINT", onInt);
  signals.on("SIGHUP", onHup);
  signals.on("SIGUSR2", onDrain);
  try {
    await writeFingerprint(env.paths, live.settings);
    // Cooldowns survive a restart, so a restarted worker does not claim while every provider is still over its quota.
    const cooldowns = new Cooldowns();
    await loadCooldowns(env.paths.cooldowns, cooldowns, env.log);
    const ctx: WorkerContext = {
      api: started.api,
      paths: env.paths,
      live: () => live,
      workflowsUrl: started.workflowsUrl,
      checkHealth: async () => {
        live = await checkHealth(live, deps);
      },
      timings,
      log: env.log,
      cooldowns,
      ...(env.fetch ? { fetchWorkflow: env.fetch } : {}),
    };
    await startupCleanup(env.paths, started.api, env.log, timings);
    await pruneLocalData(ctx).catch((error: unknown) => env.log.error("retention.failed", { error }));
    const stopRetention = scheduleRetention(ctx);
    // An edited settings.yaml reloads like SIGHUP; keys that need a restart are refused and logged, as with SIGHUP.
    const settingsWatch = watchSettings(env.paths.settings, timings.settingsCheckMs, () => reload("file"));
    env.log.info("worker.started", {
      name: live.settings.worker.name,
      pid: process.pid,
      providers: live.providers.map((p) => p.name),
      max_agents: live.settings.worker.max_agents,
      mode: live.settings.worker.mode,
    });
    try {
      await pullLoop(ctx, shutdown.signal, Math.random, drain.signal);
    } finally {
      stopRetention();
      settingsWatch.stop();
    }
    return 0;
  } finally {
    signals.off("SIGTERM", onTerm);
    signals.off("SIGINT", onInt);
    signals.off("SIGHUP", onHup);
    signals.off("SIGUSR2", onDrain);
    await releasePidFile(env.paths.pid);
  }
}
