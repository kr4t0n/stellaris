import path from "node:path";
import type { CliKind, Name } from "@stellaris/shared";

/**
 * Every path in a runner's own data directory: the board mirror, agent homes, project
 * repositories and worktrees, what its CLIs keep, and what the runner last synced. The root is
 * made absolute, since paths reach git commands that run inside a repository and CLIs that run
 * inside a worktree.
 */
export class RunnerLayout {
  readonly root: string;

  constructor(root: string) {
    this.root = path.resolve(root);
  }

  /** The read-only mirror of the board's projection that agents read with their file tools. */
  get board(): string {
    return path.join(this.root, "board");
  }

  /** The runner's copy of an agent's home, and the agent's working directory in the society scope. */
  agent(name: Name): string {
    return path.join(this.root, "agents", name);
  }

  /** The repository of a project that lives on this runner. */
  repo(slug: Name): string {
    return path.join(this.root, "repos", slug);
  }

  /**
   * Where a project's repository arriving from another runner is put together before it takes the
   * place of `repo(slug)`; the dot keeps it apart from every project slug.
   */
  incoming(slug: Name): string {
    return path.join(this.root, "repos", ".incoming", slug);
  }

  worktree(agent: Name, slug: Name): string {
    return path.join(this.root, "worktrees", agent, slug);
  }

  /** A task conversation's own worktree. The dot keeps it apart from every project slug. */
  taskWorktree(agent: Name, taskId: string): string {
    return path.join(this.root, "worktrees", agent, ".tasks", taskId);
  }

  /** A proposal's or a topic's conversation's own worktree in a project. */
  threadWorktree(agent: Name, threadId: string): string {
    return path.join(this.root, "worktrees", agent, ".threads", threadId);
  }

  /** A channel's conversation's own worktree, by project, since every place names its own channels. */
  channelWorktree(agent: Name, slug: Name, channel: Name): string {
    return path.join(this.root, "worktrees", agent, ".channels", slug, channel);
  }

  /** The name and token an enrollment returned, with the server they belong to. */
  get credentials(): string {
    return path.join(this.root, "credentials.json");
  }

  /** What a CLI has here rather than in the account's home. */
  private cli(kind: CliKind): string {
    return path.join(this.root, "clis", kind);
  }

  /** The folder Codex has in place of the account's `~/.codex`. */
  get codexHome(): string {
    return path.join(this.cli("codex"), "home");
  }

  /** The folder Antigravity has in place of the account's `~/.gemini`, by the name it asks for. */
  get geminiDir(): string {
    return path.join(this.cli("antigravity"), "home", ".gemini");
  }

  /**
   * What Grok Build keeps: the SDK the runner installs, the home folder the SDK has in place of
   * the account's, and the sessions.
   */
  get grok(): { readonly sdkDir: string; readonly homeDir: string; readonly stateDir: string } {
    const kept = this.cli("grok");
    return {
      sdkDir: path.join(kept, "sdk"),
      homeDir: path.join(kept, "home"),
      stateDir: path.join(kept, "sessions"),
    };
  }

  /** The hashes a copied tree last agreed on with the server. */
  syncState(tree: string): string {
    return path.join(this.root, "sync", `${tree}.json`);
  }
}
