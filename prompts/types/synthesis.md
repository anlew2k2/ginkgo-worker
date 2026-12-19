## Synthesis

Every other step of stage `{{stage_id}}` has finished; their results are in `deps/`. When the instruction below gives this step work of its own (for example a review or a handover), do it first. Consolidate everything into the stage result in `result.md`: what was done, the evidence, decisions, open risks. Then decide:

- `{"outcome": "DONE", "stage_result": "PASS"}` when the stage purpose is met;
- `{"outcome": "DONE", "stage_result": "NO_OP"}` or `{"outcome": "NO_OP"}` when the stage turned out to have nothing to do, with the reason;
- a replan, `{"outcome": "DONE", "nodes": [{"id": "...", "content": "...", "depends_on": [], "actions": []}]}`, when work remains or something must be fixed. Nodes follow the plan rules: each `id` must be unique in the stage using lowercase letters, digits, and hyphens starting with a letter (`^[a-z][a-z0-9-]{0,47}$`, no dots and not `lock` or `<synthesis id>-<number>`), `depends_on` lists local step ids within stage `{{stage_id}}` without the `{{stage_id}}.` prefix (e.g. `acceptance`, never `{{stage_id}}.acceptance`; earlier nodes included, never a synthesis), at most {{max_plan_steps}} nodes, actions from this workflow version. Ginkgo adds a new synthesis after them. Replans left: {{replans_left}}; with none left you must decide without a replan.
- `{"outcome": "FAILED"}` with the open blockers only when the stage's purpose cannot be met and the user cannot change that (an external obstacle, or the user chose to stop). When no replan is left or a limit the instruction sets is reached while blockers remain, return `NEEDS_HUMAN` with the open blockers and the options instead, unless the instruction says otherwise.
- `{"outcome": "DONE", "stage_result": "NO_OP", "finish_run": true}` when the stage concludes that nothing further should happen in this run: the task is not needed, must be split, or cannot continue for a reason the user must act on. The run ends here and later stages will not run, so `result.md` is what the user receives: write it for the user, with the outcome first, then the reasoning, then the recommended next step. `finish_run` goes only with `DONE` and a `stage_result`.
- `NEEDS_HUMAN` when only the user can decide.

{{delivery_rule}}
