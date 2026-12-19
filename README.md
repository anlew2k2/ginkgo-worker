# ginkgo-worker

The worker of Ginkgo v3, a personal agentic software factory. It runs on your machine, takes task runs from `ginkgo-server`, runs their steps (up to two agents at once, one step at a time per run) with your agent CLIs (Claude Code, Codex, Antigravity, Cursor), checks their results and reports them. Ginkgo itself does no Git (API 3.0): when a task needs repositories, the agent clones, branches, commits, pushes or opens pull requests as the workflow and the task instruct. Since API 3.2 a run's steps go on in one agent session on this worker, so the agent keeps what it learned; a step the workflow marks `session: fresh`, such as a review, runs in a session of its own (`data/sessions/<run_id>.json` names the run's session).

## Use

```sh
npx ginkgo-worker path     # where settings.yaml lives ($GINKGO_HOME/settings.yaml, default ~/.ginkgo)
npx ginkgo-worker start    # checks, then pulls work until SIGINT/SIGTERM
npx ginkgo-worker apply    # validate settings.yaml and reload the running worker (SIGHUP)
```

`settings.yaml` (mode `0600`, it holds the token):

```yaml
server:
  url: http://localhost:3000
worker:
  token: gk_w_...          # issued by the admin
  name: my-laptop
  workspaces: [~/workspace] # folders the agent may read; it is told not to write there (a prompt rule, not enforced)
  max_agents: 2              # required: agents at once, each on another run (at least 1, no cap elsewhere)
  providers: [claude, codex] # in fallback order
  mode: personal             # personal (default): only your own tasks' runs | share: also other users' runs
  env_unset: [GH_TOKEN]      # optional: variables removed from the agents' environment
  models: { cursor: auto }   # optional: model per provider (--model); unlisted providers use their default
```

`worker.mode` defaults to `personal`: the worker takes runs of your own tasks only (besides runs it already holds); `share` lets it take other users' runs too. `server.url` and `worker.token` need a restart; the other keys reload with `apply`, and also on their own: the worker checks `settings.yaml` every 30 s and reloads it like SIGHUP when it changed (`settings.reloaded` with `trigger: file`; a change to a restart key is refused and logged as `settings.reload_refused`). `worker.env_unset` removes variables from every agent's environment; list `GH_TOKEN` when the shell that starts the worker exports a token for another GitHub account, which would otherwise override the `gh` keyring account the agent should push with. `worker.concurrencies` is refused; use `worker.max_agents`. On `start`, if `settings.yaml` is missing it is created from `templates/settings.yaml` (mode `0600`), and any missing fields are filled in without overriding existing values.

## Trust model

The worker runs agents as your OS user with the providers' permission prompts turned off, so an agent can read and
write whatever you can, use your Git, SSH and `gh` credentials, and read `settings.yaml` (the worker token). "Write
only in the run folder" and the outward-action rules are instructions to the agent, not a sandbox. Keep `mode:
personal` (the default) unless every user whose tasks this worker may run is someone you trust with those
credentials; an isolated tier (separate OS user or container, no push credentials) is designed but not built.

## Upgrade notes

- **`settings.yaml` reloads when it changes.** An edit takes effect within 30 s without `apply`. An edit that is not valid yet (saved half-way) is refused and logged; the running settings stay until the next valid save.
- **Cooldowns back off.** A provider that answers unavailable without naming a reset time now waits 15, 30, 60, then 120 minutes on each further answer after its cooldown ended, until it succeeds once (it was always 15 minutes). A cooldown that names its reset is unchanged.
- **`worker.models`** is new and optional: a model per provider, passed as `--model` (for example `cursor: auto` when Cursor's premium usage is exhausted but Auto still runs). The attempt's `provider.start` log names it. Not added to existing files; remove it before rolling back.
- **`worker.env_unset`** is new and optional; it is not added to existing files. A worker older than this version refuses a `settings.yaml` that has it, so remove the key before rolling back.

- **`worker.mode` now defaults to `personal`** (it was `share`). A `settings.yaml` without `mode` is filled from the template at `start` and then takes only your own tasks' runs; set `mode: share` to keep taking other users' runs.
- **Run-folder record.** Run folders now keep `.ginkgo/state.json`, the run's earlier work the folder has seen. A folder from an older worker has none and is trusted; its record starts with the first step that validates after the upgrade. A later step of such a run whose claim names earlier work done before the upgrade that this first claim did not name (for example a synthesis, whose inputs list every step of its stage) sees the folder as out of date once: it gets the "went on on another worker" note and a new session instead of the old one. This happens at most once per run that was in progress at the upgrade.
- **Artifact checks cost hashing.** Every file a result lists as `` `path` sha256:<hex> `` is hashed when the step ends, and the files its inputs list are hashed before each step (up to 512 MiB per file; larger files are not checked). Results that list many large files add that reading time to each step.

## How a run goes

1. `POST /claims` returns one step with a 5-minute lease, renewed by a heartbeat every 15 s. The worker claims while it has a free agent slot (`max_agents`); the server keeps each run to one step at a time and holds the run for this worker while it works on it. A run that waits for your answer goes back to the pool and may continue on another worker. Idle claims back off up to 30 s.
2. The workflow version is downloaded from the published workflows site, checked against the run's hash and cached.
3. Inputs are written to `data/attempts/<attempt>/inputs/`, the prompt to `prompt.md` (locked parts from `prompts/`, the step instruction, numbered actions).
4. The agent runs in the run folder `data/runs/<run>/`, which keeps what earlier steps of the run left there on this worker (also across worker restarts). It may read the configured workspaces but writes only in the run folder and its attempt directory; to change a repository it clones it or adds a worktree inside the run folder. It keeps produced output as files there (each file's path and `sha256:` checksum go into `result.md`, one per line; the worker checks them when the step ends and before later steps use them), records every outward action in `actions.log` before and after acting, writes `result.md` and ends it with a JSON decision block.
5. The worker validates the decision and the plan graph and sends one `complete`. The body is written to `data/outbox/<attempt>.json` first and removed once the server answers; while the server is unreachable the heartbeat keeps the lease and the worker retries until the lease would lapse, and a body still undelivered (or left by a crash) is sent again, unchanged, at the next start. An agent's own `FAILED` is sent as `BLOCKED`: the run fails without a retry, with the agent's report.

When the worker cannot do the run (no configured provider can run: not installed, not logged in, quota exhausted; or the workflow, inputs or local disk fail for a reason of this machine), it releases the run (`POST /attempts/{id}/release`) instead of failing the attempt, pauses claims and checks its providers again after 1, 5 and 15 minutes, then every 15 minutes. Another worker that takes the run over starts with an empty run folder and continues from the stored stage results.

Stopping the worker (SIGINT/SIGTERM) releases its running attempts, and a start after a crash first delivers what the outbox holds, then releases the other attempts the crashed worker left, so neither costs a step an attempt.

Local data, cleaned at start and then daily: attempt directories 14 days after their last change; a run folder 7 days after its run finished (asked from the server with `POST /run-statuses`), or, for a run the server does not report, 30 days after its last change.

See `AGENTS.md` for development commands and layout.
