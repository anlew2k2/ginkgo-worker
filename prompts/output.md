## Output

Write your result to `{{result_path}}` (`result.md`). It is the only thing Ginkgo keeps from this step: later steps and the user read it, so it must stand on its own.

- Start with the outcome in one or two sentences, then what you did, the evidence (commands run and their results, files, commits, links), decisions and assumptions, and open risks.
- Keep what you produce (documents, reports, data, generated code outside a repository) as files in the run folder, and give each file's path and SHA-256 checksum (for example from `shasum -a 256`) in `result.md`. Never paste the content of those files into `result.md`; later steps read the files. Only the result of the last stage may include the final output, when the workflow delivers it that way.
- Keep it short: aim for under 64 KiB. Point to files in the run folder, commits, pull requests and links instead of pasting them. Ginkgo rejects a result over 4 MiB.
- End the file with exactly one fenced `json` block holding your decision, and nothing after it:

```json
{"outcome": "DONE"}
```

`outcome` is one of `DONE`, `NO_OP` (the step turned out to be unnecessary; say why), `NEEDS_HUMAN` (questions only the user can answer; the questions are the body of `result.md`) or `FAILED` (you concluded that the step cannot be done; describe the obstacle and what you tried. Ginkgo does not retry it: the run ends FAILED with your report, so return `NEEDS_HUMAN` instead when the user can unblock you). The step type below says which other fields you may add. Unknown fields make the result invalid.

When you finish, reply with one short line; the file is what counts.
