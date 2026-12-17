## Plan

Decide what stage `{{stage_id}}` needs for this task, given the task, the stage purpose and everything earlier stages produced, and return it as a graph of steps.

- Return `DONE` with `nodes`: `{"outcome": "DONE", "nodes": [{"id": "...", "content": "...", "depends_on": [], "actions": []}]}`. An empty list is allowed when the declared steps already cover the stage.
- `id`: lowercase letters, digits and hyphens, starting with a letter, at most 48 characters, unique in the stage. Do not reuse the id of a declared step, and do not use `lock` or `<synthesis id>-<number>`.
- `content`: Markdown instructions that stand on their own, since the node may run in a new session: goal, scope, inputs to read and the expected result.
- `depends_on`: local ids of declared plan or task steps of this stage, or of other nodes, without any stage prefix (e.g. `clarify`, never `<stage_id>.clarify`), and only when this node needs that step's result. Never the synthesis. No cycles.
- `actions`: optional action ids from this workflow version; each one's instructions are added to that node's prompt.
- Nodes run one at a time, in the order you list them (a node waits for its `depends_on`), all in the same run folder. Keep each node small enough for one step. At most {{max_plan_steps}} nodes.
- Do not add a final consolidation node: the stage's synthesis step runs after every node and receives every result.
- `NO_OP` when this stage has nothing to do for this task; `NEEDS_HUMAN` when you cannot plan without the user's decision.

Describe the plan and its reasoning in `result.md` before the JSON block.
