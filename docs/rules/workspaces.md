# Workspaces and git: rules

The detail behind these, and the incidents that shaped them, are in [internals/workspaces.md](../internals/workspaces.md).

## Rules

- Every conversation works in a place of its own on its runner: a task's worktree (`.tasks/<id>`), a proposal's or a topic's (`.threads/<id>`), a channel's (`.channels/<project>/<channel>`), the home worktree on `agent/<name>`, and scratch folders outside projects. Each goes when its conversation ends.
- The stage's holder has the task's branch to itself; anyone else's turn works detached at its tip. After every turn the runner commits what was left as the citizen, with `--no-verify`, detaches, and moves the branch on to commits made beside it when a fast-forward takes them (`settleTaskBranch`); what none takes is reported in the task's thread, never dropped.
- Code keeps current what holds no one's work (`syncRemote`, `followBase`, `followWorktree`, `refreshDetached`) and never merges or commits for an agent. What it left alone, and why, goes into the prompt under **Your workspace**. A default branch the remote rewrote is followed only when every commit the clone's holds had been on the remote's, by the remote-tracking branch's reflog; what it dropped is kept under `refs/stellaris/dropped`. A branch only left on that follows too, while one where someone made or put back a dropped commit, or whose reflog cannot tell, stays, says so, and lands it ([the rule](../internals/workspaces.md#a-default-branch-the-remote-rewrote-is-followed-when-the-clone-holds-nothing-of-its-own)).
- In a `merge` or `ghpr` project only the runner moves the default branch: its `reference-transaction` and `pre-push` hooks in the clone refuse anything else. It clears a `core.hooksPath` in the clone's `.git/config` and moves foreign hooks of those names aside, so the guard runs, and every CLI runs with `HUSKY=0` (`CLI_ENV`), so husky's hooks never do.
- The runner gives the CLIs no git identity: a citizen's own commits carry the runner account's global one, which `GitIdentityCheck` reports when missing. Git work on a project's clone is serialized by `withProjectLock`.
- Work on no branch is reported as `leftovers`; a conversation that ended with them gets up to three closing turns before its workspace stays.
- Homes are git repositories that the server serves through `git http-backend` and writes no tracked file in after creating them. Pushes are fast-forwards checked by a pre-receive hook, one per home at a time, and a file over 8 MB never enters history. Turns of one citizen share one copy: change a file there with the edit tool, never by rewriting it whole from an earlier read.

## Gotchas

- execa strips a final newline even from bytes; turn `stripFinalNewline` off when reading file contents or a process's answer as bytes. `serveHomeGit` reads `git http-backend`'s CGI answer, which ends in the blank line after its headers when the body is empty, as for the 4-byte probe git posts before a pack over `http.postBuffer` (1 MiB); stripped, every such push got a 502.
- `updateInstead` rewrites a home's working tree before it checks the branch, which is why a home takes one push at a time and fast-forwards only.

## Known debt

- A home that ends, because its citizen left the project or the project was archived, keeps its worktree and `agent/<name>` on the runner, as the archive convention keeps everything; nothing reports or removes them.
- The default-branch guard stops a mistaken merge, not a determined one: an agent can remove the hooks, set the runner's marker, or push with `--no-verify`, and a pull request merged on a host, or a force push there, moves the remote's default branch, which the clone follows at the next fetch; branch protection on the host is the guard there. A `core.hooksPath` set anywhere but the clone's `.git/config`, as in a file it includes or the runner account's own configuration, leaves the clone unguarded; one an agent sets in the clone during a turn, as husky's install does when `HUSKY` is changed back, holds until the runner prepares the next turn or landing there; and one set with `git config --worktree` in a linked worktree, which needs `extensions.worktreeConfig`, is never seen, since the runner reads the clone's own configuration, so git in that worktree runs no guard hook.
- A workspace whose three closing turns all failed stays on its runner, named by a `stuck_workspace` signal; nothing removes it but a hand, and a reconnecting runner that reports it gets no further closing turn.
- A home's repository keeps every version of what a citizen remembered, under the size limit and the ignores; the citizen view's History tab shows it, and nothing prunes it.
