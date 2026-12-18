## Inputs

Ginkgo prepared these files under `{{inputs_dir}}`:

- `task.md`: the task, as the user wrote it.
- `stage.md`: the purpose of this stage.
- `upstream.md`: when this task depends on other tasks, what each of them delivered (its run and result, for example a pull request). A dependency whose run is done may still have an unmerged pull request: check the real state of what you build on, and say which base you used.
- `transcript.md`: the user's questions and answers in this run so far. Where an answer conflicts with an instruction of this step, follow the user.
- `stages/<stage>.md`: the results of earlier stages, when there are any.
- `plan.md`: the result of this stage's plan step, when it has one.
- `deps/<step>.md`: the results of the steps this step depends on (for a synthesis: every other finished step of the stage).
- `attempts.md`: earlier attempts of this step and why they did not succeed. Fix those reasons first.
