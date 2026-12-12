## Plan

Decide what stage `{{stage_id}}` needs for this task, given the task, the stage purpose and everything earlier stages produced, and return it as a graph of steps.

- Return `DONE` with `nodes`: `{"outcome": "DONE", "nodes": [{"id": "...", "content": "...", "depends_on": [], "writes_code": false, "actions": []}]}`. An empty list is allowed when the declared steps already cover the stage.
- `id`: lowercase letters, digits and hyphens, starting with a letter, at most 48 characters, unique in the stage. Do not reuse the id of a declared step, and do not use `lock` or `<synthesis id>-<number>`.
- `content`: Markdown instructions for one fresh session: goal, scope, inputs to read and the expected result.
- `depends_on`: ids of declared plan or task steps of this stage, or of other nodes. Never the synthesis. No cycles.
- `writes_code`: true only when the node changes code. Code-writing nodes need the run's repositories. Give parallel code-writing nodes of the same repository disjoint areas of the code.
- `repository`: required when `writes_code` is true, and only then: the run's repository the node changes, written exactly as listed under Inputs. Each node changes one repository; split work that spans repositories into one node per repository, ordered with `depends_on` when one needs the other.
- `actions`: optional action ids from this workflow version; each one's instructions are added to that node's prompt.
- Run independent work in parallel and keep each node small enough for one session. At most {{max_plan_steps}} nodes.
- Do not add a final consolidation node: the stage's synthesis step runs after every node and receives every result.
- `NO_OP` when this stage has nothing to do for this task; `NEEDS_HUMAN` when you cannot plan without the user's decision.

Describe the plan and its reasoning in `result.md` before the JSON block.
