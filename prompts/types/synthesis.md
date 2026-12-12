## Synthesis

Every other step of stage `{{stage_id}}` has finished; their results are in `deps/`. Consolidate them into the stage result in `result.md`: what was done, the evidence, decisions, open risks. Then decide:

- `{"outcome": "DONE", "stage_result": "PASS"}` when the stage purpose is met;
- `{"outcome": "DONE", "stage_result": "NO_OP"}` or `{"outcome": "NO_OP"}` when the stage turned out to have nothing to do, with the reason;
- a replan, `{"outcome": "DONE", "nodes": [...]}`, when work remains or something must be fixed. Nodes follow the plan rules: unique new ids, `repository` on every code-writing node, `depends_on` within the stage (earlier nodes included, never a synthesis), at most {{max_plan_steps}} nodes, actions from this workflow version. Ginkgo adds a new synthesis after them. Replans left: {{replans_left}}; with none left you must decide with `stage_result`.
- `NEEDS_HUMAN` when only the user can decide.

{{workspace_rule}}

{{delivery_rule}}
