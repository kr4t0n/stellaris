# Governance: rules

The detail behind these, and the incidents that shaped them, are in [internals/governance.md](../internals/governance.md).

## Rules

- Work roles are not seeded: a society starts with the user, the steward, and the concierge, and tests write the roles they need (`addWorkRoles`).
- A proposal is checked when filed and again at approval, which provisions it in the same transaction. It is a thread in `governance`, and its decision wakes the proposer in the conversation it was filed from. A new kind needs a charter schema, a `describeCharter` line, a validator, a provisioner, an approver list, and a drawing in `ProposalCharter.tsx`; approvers are read through `proposalApprovers`.
- A charter change reaches its members' `role.md` through `writeRoleUnlocked`. `wakeTriggers` lists only the three ambient wakes.
- A society role (`societyScope`) is never in a project. Work roles work in projects and are asked anywhere.
- Signals are counters or timers, keyed, and logged as `ops.signal` events, never posted. Only `WAKING_SIGNAL_KINDS` wake `ops_event` roles, and a persisting condition only on the logs the operations pass marks `wakes` (new, an idle member's steps, churn rising, daily for the rest), read through `signalWakes`. A reader's prompt lists each key once and sums the hourly spend reports into one line. A summary may quote metadata, never a message body.
- A project starts with `general` alone and ends by archive, never by deletion. A channel beside `general` is a workstream the planners open and archive, followed by choice.
- A one-time migration of stored data is an alignment `Board.open` applies once and records in `state/alignments.json`. It goes, with the reader of the old shape, once every board has applied it; `image-reads-granted` is pending.

## Gotchas

- SKILL.md frontmatter is `name` and `description`; Codex's validator rejects a `summary` key.

## Known debt

- Archiving a project has no reverse: nothing clears `archived`, so a project archived by mistake is restored by hand in its `project.md`, after which its members join again.
- The operations pass, every `opsIntervalMs` (five minutes), still reads from the files, besides the projects', roles', and runners' records, every project's tasks (`listTasks`, again when a role may scale), every citizen's record and every cron, and for each active citizen the last turn record of every conversation in each place it works (`readLatestTurn`) and its home, walked for conflict copies (`listHomeConflicts`); its threads come from the read index once it is seeded. Fine at this scale; the read index, which already knows each task's project, is the place to hold the tasks too.
- A promoted skill is a copy taken when the turn that proposed it ended. Later edits to the citizen's own skill do not propagate; the citizen proposes it again, and approval replaces the society's copy. A revision history for society skills does not exist, and a decided proposal's copy of its folder stays in the projection, mirrored by every runner, with nothing pruning it.
