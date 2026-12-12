# ginkgo-worker

Ginkgo v3 worker: an npm CLI run on contributors' machines. It pulls work from `ginkgo-server` over REST, assembles prompts, runs agent CLIs under supervision, validates their results, does all Git, and reports back. It never touches a database. Spec (Vietnamese): `adrs/harness-sdlc/personal-agentic-software-factory/v3/` (`worker.md`, `operations.md`, `workflows.md`, `decisions.md`, `scope.md`). Contract: `contracts/server-openapi.yaml` (copied from `ginkgo-server/docs/openapi.yaml`) plus `ginkgo-server/docs/protocol.md`. The spec wins over code comments.

## Commands

| Purpose | Command |
| --- | --- |
| Install | `pnpm install --frozen-lockfile` (Node >= 24, pnpm 11) |
| Run from source | `node src/cli/main.ts start` (Node type stripping; `GINKGO_HOME` defaults to `~/.ginkgo`) |
| Build `dist/` | `pnpm build` |
| Types / lint | `pnpm typecheck`, `pnpm lint` (oxlint type-aware, `.oxlintrc.json`) |
| Format | `pnpm format` (Prettier (`.prettierrc.json`, width 160), `.ts` files only); `pnpm format:check` in `check` |
| Size cap (512 lines) / layering | `pnpm check:size`, `pnpm check:imports` |
| Tests | `pnpm test` (unit, supervisor, Git with local bare origins, loop against a fake server) |
| All local checks | `pnpm check` |
| Live provider smoke | `pnpm test:providers` (`GINKGO_LIVE_ONLY=claude` limits providers; costs tokens) |
| Sync the contract | `node scripts/sync-contract.ts <path-or-url> <server-sha>` then `pnpm contract:types` (regenerates `src/client/generated/openapi.ts`; commit both) |

## Layout

Dependencies point downward only; `scripts/check-imports.ts` enforces it.

| Path | Owns | May import |
| --- | --- | --- |
| `src/cli/` | `start`, `path`, `apply`; signal wiring; package version | everything |
| `src/usecases/` | Attempt lifecycle (lease, heartbeat, `complete`), STEP job (inputs, workdir, prompt, provider fallback, result decision, Git finishing), MERGE job loop, G1 integration branch, step branches and delivery check, pull loop, startup checks and cleanup | services, client, config, domain, lib |
| `src/services/` | Supervisor (process groups, journal, reaping), Git (`git` runner, checkouts, repo operations), provider adapters and the fixture agent, workflow download and cache, prompt assembly, lease journal, input files, retention | client, config, domain, lib |
| `src/client/` | Typed HTTP client and response decoders over the generated contract types (`generated/` is generated, exempt from the size cap and lint) | domain, lib |
| `src/config/` | `GINKGO_HOME` layout, `settings.yaml` decoding (mode 0600), restart-only keys | domain, lib |
| `src/domain/` | Agent result protocol, plan graph validation, outcome decision, workflow index, file set and hash, failure types | lib |
| `src/lib/` | Decoding, files, logging, retry, time | nothing |
| `prompts/` | The locked prompt parts (A3); `{{placeholders}}` only here and only names in `KNOWN_PLACEHOLDERS` | |
| `test/` | Git, loop, startup and apply tests; helpers (local origins, fake merge server, fake engine and HTTP server, temp home); golden prompts; the sample workflow | |

Unit tests sit next to their module as `<module>.test.ts`; multi-layer tests live in `test/`.

## Rules

- TypeScript strict, ESM, Node type stripping: no enums, namespaces or parameter properties; `import type`; relative imports end in `.ts` (rewritten to `.js` by `tsc`).
- No `any`, no unchecked casts on external data: decode HTTP bodies, YAML, JSON files and agent output at the boundary (`src/lib/decode.ts`, `src/client/decode.ts`). Wrap errors with `{ cause }`.
- Never log or print the worker token or prompt contents. Provider processes get a scrubbed environment (no `GINKGO_*`, no database variables).
- Git only through `src/services/git/git.ts`: argument arrays, hooks disabled, no prompts, time bounds. Agents never push; the integration branch is only pushed fast-forward; step branches are pushed with `--force-with-lease` at the value read.
- Push guard (a mistake guard, not a security boundary): the provider environment sets, through `GIT_CONFIG_COUNT`, `remote.origin.pushurl=ginkgo-agents-must-not-push://disabled` and `push.default=nothing`, so an agent's accidental `git push` fails. Agents still run with the user's credentials. The worker's own Git calls never inherit the provider environment.
- Only `ginkgo/` step branches are ever deleted on origin; step branches from the server are decoded against that namespace.
- Untrusted files the agent writes (`result.md`) are read as regular files only, never through a symlink, FIFO or device, and at most 4 MiB.
- At startup every directory under `data/worktrees/` is a leftover (nothing runs yet): it is unregistered from its checkout and deleted, freeing its step branch. A read-only step's folder there holds one worktree per repository; each is unregistered.
- A run is a set of repositories (API 2.0, MR1–MR8): a code-writing step changes exactly the repository its claim names; the integration branch intent covers the whole set; MERGE and delivery go repository by repository.
- Every provider runs as its own process group, journaled before it executes (gate), stopped with SIGTERM → grace → SIGKILL to the group.
- Failures that end an attempt are `AttemptFailure(cause, detail)`; a lost lease is `LeaseLost` (abandon, never complete).
- Tests use a temporary `GINKGO_HOME`, real Git with local bare origins, `GIT_CONFIG_GLOBAL=/dev/null` and an explicit identity (`test/setup.ts`). Never touch the real `~/.ginkgo`.
- The fixture provider runs only with `GINKGO_FIXTURE_AGENTS=1`; its script is the task's ```` ```ginkgo-fixture ```` block (`src/services/fixture/script.ts`).
- Files at most 512 lines; split by responsibility. Keep `pnpm check` green. Pin exact dependency versions.
