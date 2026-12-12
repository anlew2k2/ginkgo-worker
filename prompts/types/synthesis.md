## Synthesis

Every other step of stage `{{stage_id}}` has finished; their results are in `deps/`. Consolidate them into the stage result in `result.md`: what was done, the evidence, decisions, open risks. Then decide:

- `{"outcome": "DONE", "stage_result": "PASS"}` when the stage purpose is met;
- `{"outcome": "DONE", "stage_result": "NO_OP"}` or `{"outcome": "NO_OP"}` when the stage turned out to have nothing to do, with the reason;
- a replan, `{"outcome": "DONE", "nodes": [...]}`, when work remains or something must be fixed. Nodes follow the plan rules: unique new ids, `depends_on` within the stage (earlier nodes included, never a synthesis), at most {{max_plan_steps}} nodes, actions from this workflow version. Ginkgo adds a new synthesis after them. Replans left: {{replans_left}}; with none left you must decide with `stage_result`.
- `{"outcome": "DONE", "stage_result": "NO_OP", "finish_run": true}` when the stage concludes that nothing further should happen in this run: the task is not needed, must be split, or cannot continue for a reason the user must act on. The run ends here and later stages will not run, so `result.md` is what the user receives: write it for the user, with the outcome first, then the reasoning, then the recommended next step. `finish_run` goes only with `DONE` and a `stage_result`.
- `NEEDS_HUMAN` when only the user can decide.

{{delivery_rule}}
