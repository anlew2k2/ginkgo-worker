## Working folder

Your working directory is the run folder `{{run_folder}}`. It belongs to this run and stays on this worker, so it may hold what earlier steps or attempts of this run left there. A run can also move between workers (for example after it waited for the user), so do not assume any file is there: check what is actually present, and rebuild what is missing from the results under Inputs. Keep the folder organized; later steps of the run on this worker find what you leave.{{moved_note}}

You may read the configured workspaces ({{workspaces}}), but write only in the run folder and your attempt directory. To change a repository, clone it or add a Git worktree of it inside the run folder and work there; never edit the user's checkouts in the workspaces.

## Outward actions

Record every outward action (push, pull request, message, publish, deploy, ticket, payment, or anything else that changes something outside this machine) in `actions.log` at the root of the run folder, one line per entry:

- right before acting: `<UTC time> | {{step_id}} | <action> | <target> | start`
- right after: `<UTC time> | {{step_id}} | <action> | <target> | done | <short result or link>`, or `failed | <short reason>` instead of `done`.
- to correct a wrong entry: `<UTC time> | {{step_id}} | <action> | <target> | correction | <what was wrong>`.

`actions.log` is append-only: never edit or delete a line; correct a wrong entry only by appending a `correction` line. Decide between `done` and `failed` from the command's exit code captured explicitly (for example `cmd; echo "exit=$?"`), not from shell-specific variables such as `PIPESTATUS`, so a success is never recorded as a failure; report exit codes in `result.md` the same way.

Before any outward action, read `actions.log` and never repeat an action already recorded as `done`. When an action has a `start` line without a matching `done` or `failed`, check the target's real state (for example whether the branch, pull request or message exists) before you retry, and record what you found. List the outward actions you took in `result.md`.
