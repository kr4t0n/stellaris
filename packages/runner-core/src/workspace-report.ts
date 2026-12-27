import type { Ahead, BranchWork, Listed, RemoteSync, WorktreeState } from "./git.js";

/**
 * What a turn's prompt says of its workspace once the runner has prepared it. Code keeps refs and
 * worktrees current where that loses nothing; everything here is left to the agent to decide.
 */
export interface WorkspaceReport {
  readonly defaultBranch: string;
  readonly remote: RemoteSync;
  readonly worktree:
    | {
        /** A task's worktree: what landed on the default branch since its branch forked. */
        readonly kind: "task";
        readonly branch: string;
        /** Whether the worktree is at the branch's tip, which uncommitted changes may keep it from. */
        readonly atTip: boolean;
        readonly work: BranchWork;
        /** Who holds the task's stage when it is not this turn's citizen, which leaves it the branch. */
        readonly holder: string | null;
        /** Commits the worktree holds that the task's branch lacks, by `GitOps.beyondBranch`. */
        readonly beyond: Listed;
        readonly state: WorktreeState;
        readonly behind: Ahead;
      }
    | {
        /** The citizen's own worktree, on its own branch, which never lands by itself. */
        readonly kind: "home";
        readonly branch: string;
        readonly state: WorktreeState;
        readonly work: BranchWork;
        readonly moved: boolean;
        readonly behind: Ahead;
      }
    | {
        /** A thread's or a channel's worktree, which goes when its conversation ends. */
        readonly kind: "own";
        readonly state: WorktreeState;
        readonly moved: boolean;
        readonly behind: Ahead;
      };
}

function listed(list: Listed): string {
  const more = list.total - list.items.length;
  return `${list.items.map((item) => `\`${item}\``).join(", ")}${more > 0 ? `, and ${more} more` : ""}`;
}

function commits(n: number): string {
  return n === 1 ? "1 commit" : `${n} commits`;
}

/** The prompt's section on the workspace, or an empty string when there is nothing to say. */
export function renderWorkspaceReport(report: WorkspaceReport): string {
  const { defaultBranch: base, remote, worktree } = report;
  const notes: string[] = [];
  if (remote.fetchError !== undefined) {
    notes.push(
      `Fetching the project's remote failed (${remote.fetchError}), so the code here may be behind it.`,
    );
  }
  if (remote.diverged !== undefined) {
    notes.push(
      `This runner's ${base} and origin/${base} have diverged: ${commits(remote.diverged.here)} only here and ${commits(remote.diverged.there)} only on the remote. Nothing here merges them.`,
    );
  }
  if (remote.rewritten !== undefined) {
    notes.push(
      `origin/${base} was rewritten, so this runner's ${base} moved with it, from ${remote.rewritten.from} to ${remote.rewritten.to}. Every commit that left ${base} had been on origin/${base}, and the clone keeps them.`,
    );
  }
  const { state } = worktree;
  if (worktree.kind === "task") {
    const { beyond, own, broughtBack } = worktree.work;
    const dropped = beyond.total - own.total;
    if (worktree.behind.commits.total > 0) {
      const { files } = worktree.behind;
      const changing = files.total > 0 ? `, changing ${listed(files)}` : "";
      const decision = dropped > 0 ? "" : ` Merging ${base} into it is your decision.`;
      notes.push(
        `${commits(worktree.behind.commits.total)} landed on ${base} since your branch ${worktree.branch} left it${changing}.${decision}`,
      );
    }
    if (dropped > 0 && own.total > 0) {
      notes.push(
        `${worktree.branch} still holds ${commits(dropped)} that origin/${base} dropped when it was rewritten. A landing or a pull request from it brings ${dropped === 1 ? "it" : "them"} back, with ${base} merged into it or not. Its own work is ${listed(own)}: putting that alone on ${base}, by a rebase or a cherry-pick, is your decision.`,
      );
    } else if (broughtBack) {
      notes.push(
        `${worktree.branch} holds ${commits(dropped)} that origin/${base} dropped when it was rewritten: ${listed(beyond)}. It was left there, since someone may have put ${dropped === 1 ? "it" : "them"} there on purpose, and a landing or a pull request from it brings ${dropped === 1 ? "it" : "them"} back. If that is not meant, move ${worktree.branch} to ${base}.`,
      );
    }
    if (worktree.beyond.total > 0) {
      notes.push(
        `This worktree holds commits that ${worktree.branch} lacks, so it was left where it is rather than switched to ${worktree.branch}: ${listed(worktree.beyond)}. The runner moves ${worktree.branch} on to them when a turn in this task ends with the branch free, if they build on its tip; if it has moved on without them, put what matters on it yourself, by a merge or a cherry-pick, and drop the rest.`,
      );
    } else if (!worktree.atTip) {
      const onto = worktree.holder === null ? worktree.branch : `--detach ${worktree.branch}`;
      notes.push(
        `This worktree was left at ${state.head.slice(0, 7)}, off the tip of ${worktree.branch}, because git would not move it over what is uncommitted here: ${listed(state.uncommitted)}. Stash that, or end a merge that is under way, run \`git switch ${onto}\`, and put back what you stashed before you commit.`,
      );
    } else if (state.branch === null) {
      const why =
        worktree.holder === null
          ? `another turn in this task has ${worktree.branch} checked out`
          : `${worktree.holder} holds the task's stage, and its turns have ${worktree.branch} to themselves`;
      notes.push(
        `This worktree is detached at the tip of ${worktree.branch}, because ${why}. Commits you make here reach ${worktree.branch} only when it takes them: \`git push . HEAD:${worktree.branch}\` fast-forwards it to them once no other worktree has it checked out, and git refuses it otherwise, as it refuses anything but a fast-forward. The runner does the same when a turn in this task ends with the branch free, and tells the task's thread of commits that no longer build on its tip. Until then ${worktree.branch} lacks them, so push HEAD rather than ${worktree.branch} to a remote, and name commits rather than the branch in a handover. Work left uncommitted stays here for your next turn in this task.`,
      );
    }
  }
  if (worktree.kind === "home") {
    if (state.branch !== worktree.branch) {
      notes.push(
        `Your worktree is on ${state.branch ?? "a detached commit"}, not on your branch ${worktree.branch}.`,
      );
    }
    const { beyond, own } = worktree.work;
    if (own.total > 0) {
      notes.push(
        `Your branch ${worktree.branch} holds ${commits(own.total)} that ${own.total === 1 ? "is" : "are"} not on ${base}: ${listed(own)}. Nothing lands them by itself: land what matters through a task, by putting it on the task's branch, and drop the rest.`,
      );
    }
    const dropped = beyond.total - own.total;
    if (dropped > 0) {
      notes.push(
        `Your branch ${worktree.branch} still holds ${commits(dropped)} that origin/${base} dropped when it was rewritten${own.total === 0 ? `: ${listed(beyond)}` : ""}. Leave ${dropped === 1 ? "it" : "them"} out of what you land, unless ${dropped === 1 ? "it is" : "they are"} meant to come back.`,
      );
    }
  }
  if (worktree.kind !== "task") {
    if (state.uncommitted.total > 0) {
      notes.push(`Uncommitted here: ${listed(state.uncommitted)}.`);
    }
    if (worktree.kind === "own" && state.onNoBranch.total > 0) {
      notes.push(`Commits here on no branch: ${listed(state.onNoBranch)}.`);
    }
    if (worktree.kind === "own" && (state.uncommitted.total > 0 || state.onNoBranch.total > 0)) {
      notes.push(
        "This worktree goes when its conversation ends. Land what matters through a task, by switching this worktree to its branch task/<id> and committing there, and discard the rest.",
      );
    }
    if (!worktree.moved && worktree.behind.commits.total > 0) {
      notes.push(
        `It was not brought up to ${base}, which has ${commits(worktree.behind.commits.total)} it lacks, because of what it holds.`,
      );
    }
  }
  if (notes.length === 0) {
    return "";
  }
  return ["## Your workspace", "", ...notes.map((note) => `- ${note}`)].join("\n");
}

/** Whether a conversation's own workspace holds work no branch does. */
export function holdsLeftovers(state: WorktreeState): boolean {
  return state.uncommitted.total > 0 || state.onNoBranch.total > 0;
}
