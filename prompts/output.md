## Output

Write your result to `{{result_path}}` (`result.md`). It is the only thing Ginkgo keeps from this step: later steps and the user read it, so it must stand on its own.

- Start with the outcome in one or two sentences, then what you did, the evidence (commands run and their results, files, commits, links), decisions and assumptions, and open risks.
- Keep it short: aim for under 64 KiB. Point to larger artifacts (commits, branches, links) instead of pasting them. Ginkgo rejects a result over 4 MiB.
- End the file with exactly one fenced `json` block holding your decision, and nothing after it:

```json
{"outcome": "DONE"}
```

`outcome` is one of `DONE`, `NO_OP` (the step turned out to be unnecessary; say why), `NEEDS_HUMAN` (questions only the user can answer; the questions are the body of `result.md`) or `FAILED` (you could not do the step; describe the obstacle and what you tried). The step type below says which other fields you may add. Unknown fields make the result invalid.

When you finish, reply with one short line; the file is what counts.
