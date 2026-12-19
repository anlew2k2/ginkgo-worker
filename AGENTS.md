# ginkgo-worker

Ginkgo v3 worker: an npm CLI run on contributors' machines. It takes runs from `ginkgo-server` over REST (API 3.0, NG1–NG14) and runs up to two agents at once, assembles prompts, runs agent CLIs under supervision in the run folder, validates their results, and reports back or releases the run. It never touches a database and does no Git. Spec (Vietnamese): `adrs/harness-sdlc/personal-agentic-software-factory/v3/` (`worker.md`, `operations.md`, `workflows.md`, `decisions.md`, `scope.md`). Contract: `contracts/server-openapi.yaml` (copied from `ginkgo-server/docs/openapi.yaml`) plus `ginkgo-server/docs/protocol.md`. The spec wins over code comments.

## Commands

| Purpose | Command |
| --- | --- |
| Install | `pnpm install --frozen-lockfile` (Node >= 24, pnpm 11) |
| Run from source | `node src/cli/main.ts start` (Node type stripping; `GINKGO_HOME` defaults to `~/.ginkgo`) |
| Build `dist/` | `pnpm build` |
| Types / lint | `pnpm typecheck`, `pnpm lint` (oxlint type-aware, `.oxlintrc.json`) |
| Format | `pnpm format` (Prettier (`.prettierrc.json`, width 160), `.ts` files only); `pnpm format:check` in `check` |
| Size cap (512 lines) / layering | `pnpm check:size`, `pnpm check:imports` |
| Tests | `pnpm test` (unit, supervisor, loop against a fake server with the fixture agent) |
| All local checks | `pnpm check` |
| Live provider smoke | `pnpm test:providers` (`GINKGO_LIVE_ONLY=claude` limits providers; costs tokens) |
| Sync the contract | `node scripts/sync-contract.ts <path-or-url> <server-sha>` then `pnpm contract:types` (regenerates `src/services/ginkgo-client/generated/openapi.ts`; commit both) |

## Layout

Dependencies point downward only; `scripts/check-imports.ts` enforces it.

| Path | Owns | May import |
| --- | --- | --- |
| `src/cli/` | `start`, `path`, `apply`, `drain`; signal wiring; package version | everything |
| `src/usecases/` | Attempt lifecycle (lease, heartbeat, `complete` or release), STEP job (inputs, run folder, prompt, provider fallback, result decision), pull loop (up to `max_agents` attempts, paused after a release until a health check passes), retention (with run statuses from the server), startup checks, health check and cleanup | services, ginkgo-client, config, domain, lib |
| `src/services/` | Supervisor (process groups, journal, reaping), provider adapters and the fixture agent, workflow download and cache, prompt assembly, run folders, lease journal, input files, retention | ginkgo-client, config, domain, lib |
| `src/services/ginkgo-client/` | The ginkgo-server client: typed HTTP client, response decoders and contract type aliases (`types.ts`) over the generated contract types (`generated/` is generated, exempt from the size cap and lint). A layer of its own in `check-imports` | domain, lib |
| `src/config/` | `GINKGO_HOME` layout, `settings.yaml` decoding (mode 0600), template sync, restart-only keys | domain, lib |
| `src/domain/` | Agent result protocol, plan graph validation, outcome decision, workflow index, file set and hash, failure types | lib |
| `src/lib/` | Decoding, files, logging, retry, time | nothing |
| `prompts/` | The locked prompt parts (A3); `{{placeholders}}` only here and only names in `KNOWN_PLACEHOLDERS` | |
| `templates/` | Packaged configuration templates (`settings.yaml`) used to initialize and backfill `GINKGO_HOME` | |
| `test/` | Loop, startup, apply and attempt tests; helpers (fake engine and HTTP server, loop harness, temp home); golden prompts; the sample workflow | |

Unit tests sit next to their module as `<module>.test.ts`; multi-layer tests live in `test/`.

## Rules

- TypeScript strict, ESM, Node type stripping: no enums, namespaces or parameter properties; `import type`; relative imports end in `.ts` (rewritten to `.js` by `tsc`).
- No `any`, no unchecked casts on external data: decode HTTP bodies, YAML, JSON files and agent output at the boundary (`src/lib/decode.ts`, `src/services/ginkgo-client/decode.ts`). Wrap errors with `{ cause }`.
- Never log or print the worker token or prompt contents. Common token patterns (`ghp_`/`gho_`/`github_pat_`, `sk-`/`sk-ant-`, `gk_u_`/`gk_w_`, `xox[bp]-`, AWS key ids, `Bearer <token>`) are redacted from provider failure details, from failure details and release reasons sent to the server, and from every log line (`src/lib/redact.ts`, R-20). Provider processes get a scrubbed environment (no `GINKGO_*`, no database variables).
- No Git in the worker (NG2): branches, commits, pushes and pull requests are the agent's work, as the workflow and the task instruct; outward actions need authority in the task or the user's answers (`prompts/boundaries.md`). The provider environment has no push guard.
- Untrusted files the agent writes (`result.md`) are read as regular files only, never through a symlink, FIFO or device, and at most 4 MiB.
- Up to `worker.max_agents` attempts at once, each of a different run (NG8). The key is required in `settings.yaml`, at least 1, reloadable, and that file is its only source: neither the worker code nor the server caps it. The server keeps a run to one step at a time (NG3). Heartbeat every 15 s; idle claim backoff 5 s → 15 s → 30 s.
- The run folder `data/runs/<run_id>/` (NG5) is the agent's working directory for every step of the run on this worker; it is created at the run's first step here and survives restarts. A new folder while the claim already carries earlier work (`stages/`, `plan`, `deps/`, a question in the transcript or an earlier attempt) means the run moved from another worker (NG9: a run waiting for the user returns to the pool); the prompt says so and never promises files in the folder.
- Retention (NG10), at start and daily: attempt directories after 14 days; a run folder only when `POST /run-statuses` reports its run finished more than 7 days ago, or, when the server does not report the run, after 30 days without changes. If the server cannot answer, every run folder is kept.
- Drain (`ginkgo-worker drain`, SIGUSR2): claim nothing new, let running attempts finish normally, then exit 0 — use it to upgrade without throwing away steps in progress.
- Provider cooldowns (`src/domain/cooldown.ts`): a provider that answers `unavailable` stays out of use until the reset time its message names, or 15 minutes; while every provider cools down the pull loop claims nothing and the pause after a release lasts until the earliest reset. Cooldowns are saved to `data/cooldowns.json` and restored at start (entries that ended or cannot be read are dropped with a log line). A provider whose resumed session answered `unavailable` is not launched again in the same attempt. Cursor's envelope text (`result`) counts for the classification, like Claude's.
- Completion outbox (R-4, `src/usecases/delivery.ts`, `src/services/outbox.ts`): before `complete` or `release` is sent, its exact body goes to `data/outbox/<attempt_id>.json` (0600, atomic). The heartbeat keeps running while delivery retries transient failures until the lease would lapse (last successful heartbeat's send + lease length); the entry is removed on any final answer (acknowledged, `LEASE_LOST`/`ATTEMPT_CLOSED`, another 4xx). An undelivered body stays and is sent again, byte for byte, at the next start, before the crash cleanup below; the server's replay rule (same body → stored reply) makes the resend safe.
- Shutdown (SIGINT/SIGTERM) stops the providers and releases each running attempt with reason "the worker is shutting down" (not counted); FAILED/HARNESS only when the server refuses the release (a release it never received stays in the outbox). After a crash, the next start delivers the outbox first (an attempt with an outbox entry is completed or released with its stored body, never released as a leftover), then releases every other leftover leased attempt the same way, with reason "the worker restarted after a crash" (G8, amended), without pausing claims.
- A claim of a run that still has a local running attempt (the user released the run and it came straight back) supersedes it: the older provider is stopped and the attempt abandoned (`attempt.superseded`), and only then does the new one start, so two agents never share a run folder.
- A synthesis may end the run early: `"finish_run": true` only with `DONE` and a `stage_result`; the worker forwards it in `complete` and rejects it anywhere else as `INVALID_OUTPUT`.
- Agent outcomes (NG11): the agent's own `FAILED` is completed with cause `BLOCKED` (the server fails the run without a retry); `INVALID_OUTPUT` is only for broken output.
- Scoped actions (`src/domain/skills.ts`): an action whose first five non-empty lines hold `Applies to: <scope>` (the fixed skills of ginkgo-workflows) is written to `<attempt>/skills/<id>.md` and listed in the prompt's `## Skills` with its scope and path; the agent reads it when its work falls within the scope. Every other action is a contract and stays inlined under `## Actions`. Inlining every skill put 160+ KB of irrelevant conventions into implement and review prompts (a React change carried the 90 KB Go convention).
- Usage (API 3.3): an attempt reports totals over every provider invocation it ran (failed resumes and fallbacks included), with `cache_write_tokens`, the provider's own `cost_usd` when it reports one, and `invocations`; a failed attempt (`AttemptFailure.usage`) reports what it spent too. Providers that report session totals on a resumed session (Claude's `total_cost_usd`, Codex's `turn.completed` tokens) are turned into the invocation's own figures by subtracting what the run's session record (`data/sessions/<run>.json`: `cost_usd`, `tokens`) held before the step. The worker refuses a server whose API minor is older than its contract's, because it sends these fields.
- The run's session record is written only after the step's result passed validation; a resumed session whose result is invalid is forgotten, so a retry starts a new session (R-3). When a provider session that worked in the run folder (its process started and it failed as an error, or hit its quota after producing output) fails and another session takes over in the same attempt, the new session gets `prompt-takeover.md`: the step's prompt plus `prompts/takeover.md`, naming each failed session, how long it ran and its error, and telling the agent to check `git status` in its clones and `actions.log` first.
- Locked prompts carry the outward-action log rule (`actions.log` in the run folder, NG12) and the output rule (files with SHA-256 checksums in the run folder, never pasted into `result.md`, NG14).
- Release (NG4): `ReleaseRequired(reason)` when no configured provider can run (every provider `unavailable`: not installed, no login, quota exhausted) or the workflow, inputs or local files fail for a reason of this machine. The attempt is released, not completed; the pull loop then pauses claims until `checkHealth` passes (after 1, 5, 15 minutes, then every 15). Ordinary failures (the agent ran, invalid result, timeout) are still completed FAILED.
- Every provider runs as its own process group, journaled before it executes (gate), stopped with SIGTERM → grace → SIGKILL to the group.
- Failures that end an attempt are `AttemptFailure(cause, detail)` with cause `PROVIDER`, `INVALID_OUTPUT`, `TIMEOUT`, `HARNESS` or `BLOCKED`; a lost lease is `LeaseLost` (abandon, never complete). With failing heartbeats, the provider is stopped and the attempt abandoned once no heartbeat has succeeded for the lease minus two heartbeat intervals (counted from the last successful heartbeat's send), so a stale agent stops before the server can hand the step to another worker (R-20). A 409 on heartbeat, and `LEASE_LOST` or `ATTEMPT_CLOSED` on complete or release (for example after the user released the run), take the lost-lease path.
- Tests use a temporary `GINKGO_HOME` (and, should one run Git, `GIT_CONFIG_GLOBAL=/dev/null` with an explicit identity, `test/setup.ts`). Never touch the real `~/.ginkgo`.
- The fixture provider runs only with `GINKGO_FIXTURE_AGENTS=1`; its script is the task's ```` ```ginkgo-fixture ```` block (`src/services/fixture/script.ts`).
- Files at most 512 lines; split by responsibility. Keep `pnpm check` green. Pin exact dependency versions.
