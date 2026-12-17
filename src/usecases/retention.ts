// Retention of local data (K26, NG10), at start and then daily: attempt directories 14 days after their last
// change; a run folder only once its run has finished, 7 days after `finished_at`. The server reports the runs
// this worker had attempts in (POST /run-statuses); a folder whose run it does not report is kept until nobody
// wrote to it for 30 days. When the server cannot answer, every run folder is kept until the next round.
import { MAX_RUN_STATUS_IDS } from "../services/ginkgo-client/api.ts";
import type { RunStatusEntry } from "../services/ginkgo-client/decode.ts";
import { listChildren, pruneOlderThan, removeChild, RETENTION_MS, RUN_RETENTION_MS, UNKNOWN_RUN_RETENTION_MS, type Child } from "../services/retention.ts";
import type { WorkerContext } from "./context.ts";

const FINISHED = new Set(["DONE", "FAILED", "CANCELLED"]);

/** Whether the folder of a run can go: finished long enough ago, or unknown to the server and untouched for 30 days. */
export function runFolderExpired(folder: Pick<Child, "mtimeMs">, run: RunStatusEntry | undefined, now: number): boolean {
  if (run === undefined) return now - folder.mtimeMs > UNKNOWN_RUN_RETENTION_MS;
  if (!FINISHED.has(run.status) || run.finished_at === null) return false;
  const finishedAt = Date.parse(run.finished_at);
  return Number.isFinite(finishedAt) && now - finishedAt > RUN_RETENTION_MS;
}

async function statusesOf(ctx: Pick<WorkerContext, "api">, runIds: readonly string[]): Promise<Map<string, RunStatusEntry>> {
  const byId = new Map<string, RunStatusEntry>();
  for (let i = 0; i < runIds.length; i += MAX_RUN_STATUS_IDS) {
    const answer = await ctx.api.runStatuses(runIds.slice(i, i + MAX_RUN_STATUS_IDS));
    for (const run of answer.runs) byId.set(run.run_id, run);
  }
  return byId;
}

export async function pruneLocalData(ctx: Pick<WorkerContext, "api" | "paths" | "log">, now = Date.now()): Promise<void> {
  const attempts = await pruneOlderThan(ctx.paths.attempts, RETENTION_MS, now);
  if (attempts.length > 0) ctx.log.info("retention.attempts", { removed: attempts.length });
  // A run's session record is rewritten at each of its steps; one untouched this long belongs to no live run.
  const sessions = await pruneOlderThan(ctx.paths.sessions, UNKNOWN_RUN_RETENTION_MS, now);
  if (sessions.length > 0) ctx.log.info("retention.sessions", { removed: sessions.length });
  const folders = await listChildren(ctx.paths.runs);
  if (folders.length === 0) return;
  let runs: Map<string, RunStatusEntry>;
  try {
    runs = await statusesOf(
      ctx,
      folders.map((f) => f.name),
    );
  } catch (error) {
    ctx.log.warn("retention.run_statuses_failed", { error, kept: folders.length });
    return;
  }
  const removed: string[] = [];
  for (const folder of folders) {
    if (!runFolderExpired(folder, runs.get(folder.name), now)) continue;
    await removeChild(folder);
    removed.push(folder.name);
  }
  if (removed.length > 0) ctx.log.info("retention.run_folders", { removed: removed.length });
}

/** Retention every `retentionEveryMs` until stopped; a failed round is logged and the next one runs as usual. */
export function scheduleRetention(ctx: Pick<WorkerContext, "api" | "paths" | "log" | "timings">): () => void {
  const timer = setInterval(() => {
    pruneLocalData(ctx).catch((error: unknown) => ctx.log.error("retention.failed", { error }));
  }, ctx.timings.retentionEveryMs);
  timer.unref();
  return () => clearInterval(timer);
}
