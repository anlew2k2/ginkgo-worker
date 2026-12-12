# ginkgo-worker

The worker of Ginkgo v3, a personal agentic software factory. It runs on your machine, pulls steps of task runs from `ginkgo-server`, runs your agent CLIs (Claude Code, Codex, Antigravity, Cursor) in fresh sessions, checks their results, and does all Git: step branches, the integration branch and merges.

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
  workspaces: [~/workspace] # where to find existing checkouts
  concurrencies: 2
  providers: [claude, codex] # in fallback order
  mode: share                # personal | share
```

`server.url` and `worker.token` need a restart; the other keys reload with `apply`. Engine merge commits use your Git identity (`user.name`, `user.email`).

## How a step runs

1. `POST /claims` returns a step (or a MERGE job) with a 5-minute lease, renewed by a heartbeat every 60 s.
2. The workflow version is downloaded from the published workflows site, checked against the run's hash and cached.
3. Inputs are written to `data/attempts/<attempt>/inputs/`, the prompt to `prompt.md` (locked parts from `prompts/`, the step instruction, numbered actions).
4. The agent runs in its working directory, writes `result.md` and ends it with a JSON decision block. A run can span several repositories (API 2.0): a code-writing step works in a worktree of its one repository on `ginkgo/<run>/<step>`; other steps get a folder with one read-only worktree per repository of the run.
5. The worker validates the decision and the plan graph, pushes the step branch or creates the integration branch in every repository of the run, verifies each delivered branch at the end, and sends one `complete`.

See `AGENTS.md` for development commands and layout.
