// The worker's home (HQ4): `GINKGO_HOME`, default ~/.ginkgo. Tests always point it at a temporary folder.
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export interface Paths {
  home: string;
  settings: string;
  pid: string;
  data: string;
  attempts: string;
  /** One working folder per run this worker held (NG5): `data/runs/<run_id>/`. */
  runs: string;
  /** The agent session each run continues in on this worker (API 3.2): `data/sessions/<run_id>.json`. */
  sessions: string;
  /** Supervisor journal of running provider groups. */
  journal: string;
  /** Attempts this worker holds a lease on (G8 cleanup). */
  leases: string;
  workflows: string;
  /** Provider cooldowns (quota or usage limit), kept across restarts: `data/cooldowns.json`. */
  cooldowns: string;
  /** Completions and releases written before they are sent, until the server answers (R-4): `data/outbox/<attempt_id>.json`. */
  outbox: string;
  /** Restart-only settings of the running worker, compared by `apply`. */
  fingerprint: string;
}

export function expandHome(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return path;
}

export function resolvePaths(env: Record<string, string | undefined> = process.env): Paths {
  const configured = env.GINKGO_HOME?.trim();
  const home = resolve(expandHome(configured ? configured : "~/.ginkgo"));
  const data = join(home, "data");
  return {
    home,
    settings: join(home, "settings.yaml"),
    pid: join(home, "worker.pid"),
    data,
    attempts: join(data, "attempts"),
    runs: join(data, "runs"),
    sessions: join(data, "sessions"),
    journal: join(data, "supervisor"),
    leases: join(data, "leases"),
    workflows: join(data, "workflows"),
    cooldowns: join(data, "cooldowns.json"),
    outbox: join(data, "outbox"),
    fingerprint: join(data, "worker-fingerprint.json"),
  };
}
