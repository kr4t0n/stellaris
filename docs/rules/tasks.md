# Tasks and landing: rules

The detail behind these, and the incidents that shaped them, are in [internals/tasks.md](../internals/tasks.md).

## Rules

- A task is a plan of stages; the core knows only `open`, `claimed`, `done`, and `abandoned`, and no role or stage name. `mayHoldStage` is the one eligibility rule, a stage may name only an active member of the project or the user, and only `PLANNING_ROLES` touch a gate or the completion effect (`gateChanges`).
- A task's thread opens with the task and closes only with it. The notes of `advance_task` and `update_task` are posted there as steps, which wake only through their stage wake.
- `holders` is history; `claimedBy` is the current holder. A send-back sets `returned` until the work reaches that stage again.
- Completion is a queued effect: the last advance of a `merge` or `ghpr` task sets `completing`, the scheduler waits for the turns in the task's thread, the runner lands it, and `finishCompletion` marks it done or reopens its last stage.
- A `ghpr` task lands the pull request linked with `update_task` `pull_request`, with a merge commit and `--match-head-commit`, only when its files equal `task/<id>`'s. Abandoning one closes the pull request and drops its branch.

## Gotchas

- Leases, not locks: a claim past its lease is open to `claim_task` and to the sweep. The sweep keeps the lease of a holder with a cron pending in the task's thread, and gives it a full lease from that cron's pause, end, or failed fire (`keptLease`), until a turn of the holder's there that named the failure completes, and keeps one the user's pause of its runner, or the limit of its CLI or its model's pool there, holds (`pausedLease`).
- Keeping a gated stage in `plan_task` means restating `gate: true`; leaving it out reads as ungating it.

## Known debt

- A `merge` project with a remote lands on the runner's clone and never pushes the merge; a project on GitHub lands through `ghpr` instead. `ghpr` merges a pull request an agent opened and linked: the board does not open one, wait for a review or a check GitHub requires (a merge GitHub refuses reopens the task), merge any way but with a merge commit, or show a pull request's state live, and a pull request it failed to close for an abandoned task stays open until someone closes it by hand.
- Gate changes are guarded by role name through `PLANNING_ROLES`, so a society that retires its steward and concierge roles leaves gates to the user alone.
