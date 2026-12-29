import { access, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  BRANCH_CHANGES_LIMIT,
  BRANCH_FILE_LIMIT_BYTES,
  BRANCH_PATCH_LIMIT_CHARS,
  CliKindSchema,
  HeldWorkspaceSchema,
  HOME_SCRATCH,
  MOVE_PACK_LIMIT_BYTES,
  moveTransferMs,
  PATH_TOKENS,
  SERVER_TOKEN,
  SOCIETY_SCOPE,
  sameConversation,
  turnStatusJsonSchema,
  WORKSPACE_TOKEN,
  type AgentEvent,
  type BranchChanges,
  type BranchChangesRead,
  type BranchDiffRead,
  type BranchFile,
  type BranchFileDiff,
  type BranchRead,
  type CliKind,
  type CliQuota,
  type CloseRequest,
  type HeldWork,
  type HeldWorkspace,
  type LandRequest,
  type MergeOutcome,
  type ModelOption,
  type Name,
  type ProjectExport,
  type ProjectExported,
  type ProjectImport,
  type ProjectImported,
  type ProjectReleased,
  type ProjectRepo,
  type StuckWork,
  type SweepResult,
  type TurnImage,
  type TurnImageFile,
  type TurnImageRead,
  type TurnImageWrite,
  type TurnJob,
  type TurnOutcome,
  type TurnWork,
  type WorkspaceConversation,
} from "@stellaris/shared";
import { renderClaudeMcpConfig, renderCodexMcpConfig } from "./config-home.js";
import { TurnControl } from "./control.js";
import { describeError } from "./errors.js";
import {
  ExecaGit,
  taskBranch,
  type GitAuth,
  type GitOps,
  type RemoteSync,
  type Rewritten,
} from "./git.js";
import { readTurnImage, TurnImageFolders, type ImagePlaces } from "./images.js";
import type { RunnerLayout } from "./layout.js";
import {
  ResumeError,
  TransientError,
  ZERO_USAGE,
  type AgentBackend,
  type AgentSpec,
  type ResidentSession,
  type TurnResult,
} from "./types.js";
import { GhPullRequests, type PullRequestOps, type PullRequestState } from "./pulls.js";
import { holdsLeftovers, renderWorkspaceReport, type WorkspaceReport } from "./workspace-report.js";

/** Where the board server keeps a move's repository, and the header that lets this runner reach it. */
export interface MoveRemote {
  url(move: string): string;
  /** An `Authorization` header line, or null for a repository at a local path. */
  readonly authorization: string | null;
}

function moveAuth(remote: MoveRemote, move: string): GitAuth | null {
  return remote.authorization === null
    ? null
    : { url: remote.url(move), header: remote.authorization };
}

export interface RunnerLog {
  info(context: object, message: string): void;
  warn(context: object, message: string): void;
  error(context: object, message: string): void;
}

export interface TurnExecutorOptions {
  readonly layout: RunnerLayout;
  readonly backends: Partial<Record<CliKind, AgentBackend>>;
  /** The runner's name, which adapters stamp on `turn_started`; known once the server welcomes it. */
  readonly runnerName: () => Name;
  readonly git?: GitOps | undefined;
  readonly log?: RunnerLog | undefined;
  /** Called whenever the set of warm sessions changes, with their keys. */
  readonly onWarmChanged?: ((keys: string[]) => void) | undefined;
  /** Where this runner reaches the board server, which a job's `SERVER_TOKEN` stands for. */
  readonly serverUrl: string;
  /** How often a project's remote is fetched at most; a minute unless set. */
  readonly fetchIntervalMs?: number | undefined;
  /** GitHub, for landing `ghpr` tasks; the `gh` CLI unless set. */
  readonly pullRequests?: PullRequestOps | undefined;
}

/** The most entries a list in a workspace report shows. */
const LISTED = 10;
const FETCH_INTERVAL_MS = 60_000;

/** Where a turn runs: the working directory, the repository, and what to hand the worktree back to. */
interface Workspace {
  readonly cwd: string;
  readonly repoDir: string;
  /** For the pair's worktree, the agent's own branch; for a task's or a thread's, null to detach; for a home, none. */
  readonly handBack: { readonly to: string | null } | null;
  readonly taskBranch: string | null;
  /** What the prompt says of the workspace, or null outside projects. */
  readonly report: WorkspaceReport | null;
  /** Whether the workspace is its conversation's own, a task's, a thread's, or a channel's. */
  readonly own: boolean;
}

/** A conversation's workspace on this runner, and the project whose repository it belongs to. */
interface Found {
  readonly held: HeldWorkspace;
  readonly dir: string;
  readonly repo: Name | null;
}

async function exists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

async function dirs(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

interface Resident {
  readonly session: ResidentSession;
  /** The CLI the session runs on; a citizen switched to another starts afresh on that one's backend. */
  readonly cli: CliKind;
  readonly token: string;
  /** The model the session started with; a citizen given another model gets a fresh session. */
  readonly model: string | undefined;
  /** The effort the session started with, which it keeps for good, as it does its model. */
  readonly effort: string | undefined;
  /**
   * The instructions the process started with, by the job's `instructionsHash` or else their text:
   * a compaction puts these back, so a process given others starts afresh.
   */
  readonly instructions: string;
  timer: ReturnType<typeof setTimeout> | null;
  /** Set when another turn of the citizen changed its memory, which this session read at its start. */
  stale: boolean;
}

const SILENT: RunnerLog = { info() {}, warn() {}, error() {} };

/**
 * Runs turn jobs on this machine: makes sure of the project's repository and the turn's worktree,
 * fills the job's path tokens with this runner's paths and its server token with this runner's
 * address for the server, renders the CLI config files, runs the turn through the CLI's adapter,
 * cold or on a warm session, and hands the worktree back. It also lands tasks in the repositories
 * that live here, reads files from their branches, and lists a CLI's models.
 */
export class TurnExecutor {
  private readonly layout: RunnerLayout;
  private readonly backends: Partial<Record<CliKind, AgentBackend>>;
  private readonly runnerName: () => Name;
  private readonly git: GitOps;
  private readonly pulls: PullRequestOps;
  private readonly log: RunnerLog;
  private readonly onWarmChanged: ((keys: string[]) => void) | undefined;
  private readonly serverUrl: string;
  private readonly projectLocks = new Map<Name, Promise<void>>();
  private readonly residents = new Map<string, Resident>();
  private readonly fetchIntervalMs: number;
  /** When each project's remote was last fetched, and why the last fetch failed, if it did. */
  private readonly fetched = new Map<Name, { at: number; error?: string | undefined }>();
  /** Where each project's default branch moved when the remote rewrote its own, until a turn is told. */
  private readonly rewritten = new Map<Name, Rewritten>();
  /** Projects whose default branch could not be guarded, said once each. */
  private readonly unguarded = new Set<Name>();
  /**
   * Where each turn whose CLI is running works and may upload an image from, by turn id; its
   * worktree is left to its own hand-back meanwhile.
   */
  private readonly imagePlaces = new Map<string, ImagePlaces>();
  /** The folders the images each turn opened with `read_image` are in, removed as the turn ends. */
  private readonly imageFolders = new TurnImageFolders();
  /** The commit each worktree's stuck work was last told at, so a hand-back tells it once. */
  private readonly stuckTold = new Map<string, string>();

  constructor(options: TurnExecutorOptions) {
    this.layout = options.layout;
    this.backends = options.backends;
    this.runnerName = options.runnerName;
    this.git = options.git ?? new ExecaGit();
    this.pulls = options.pullRequests ?? new GhPullRequests();
    this.log = options.log ?? SILENT;
    this.onWarmChanged = options.onWarmChanged;
    this.serverUrl = options.serverUrl;
    this.fetchIntervalMs = options.fetchIntervalMs ?? FETCH_INTERVAL_MS;
  }

  /**
   * The CLIs this runner has an adapter for, those that can keep a session warm, and those whose
   * running turns take steers and stops.
   */
  get clis(): { all: CliKind[]; resident: CliKind[]; steerable: CliKind[]; stoppable: CliKind[] } {
    const all = CliKindSchema.options.filter((cli) => this.backends[cli] !== undefined);
    return {
      all,
      resident: all.filter((cli) => this.backends[cli]?.startResident !== undefined),
      steerable: all.filter((cli) => this.backends[cli]?.steers === true),
      stoppable: all.filter((cli) => this.backends[cli]?.stops === true),
    };
  }

  /** Conversations with a warm session right now, as session keys. */
  get warmKeys(): string[] {
    return [...this.residents.keys()].toSorted();
  }

  async run(
    received: TurnJob,
    onEvent: (event: AgentEvent) => void,
    control: TurnControl = new TurnControl(),
  ): Promise<TurnOutcome> {
    const job: TurnJob = {
      ...received,
      mcp: { ...received.mcp, url: received.mcp.url.replaceAll(SERVER_TOKEN, this.serverUrl) },
    };
    const backend = this.backends[job.cli];
    if (backend === undefined) {
      return failed(job.session, `no backend registered for ${job.cli}`);
    }
    const home = this.layout.agent(job.agent);
    await mkdir(home, { recursive: true });
    let workspace: Workspace;
    try {
      workspace = await this.prepare(job, home);
    } catch (error) {
      return failed(job.session, `could not prepare the workspace: ${String(error)}`);
    }
    const report = workspace.report === null ? "" : renderWorkspaceReport(workspace.report);
    const spec: AgentSpec = {
      agent: job.agent,
      project: job.scope,
      cli: job.cli,
      runner: this.runnerName(),
      cwd: workspace.cwd,
      repoDir: workspace.repoDir,
      configHome: home,
      boardDir: this.layout.board,
      ...(job.model === undefined ? {} : { model: job.model }),
      ...(job.effort === undefined ? {} : { effort: job.effort }),
    };
    const fill = (text: string): string =>
      text
        .replaceAll(PATH_TOKENS.home, home)
        .replaceAll(PATH_TOKENS.board, this.layout.board)
        .replaceAll(PATH_TOKENS.worktree, workspace.cwd)
        .replaceAll(WORKSPACE_TOKEN, report);
    const instructions = fill(job.instructions);
    const prompt = fill(job.prompt);
    await this.renderConfigHome(home, instructions, job.mcp.url);
    const newSession = job.session === null;
    const session = job.session ?? (await backend.newSession(spec));
    const limits = { timeoutMs: job.limits.timeoutMs, maxTurns: job.limits.maxTurns };
    const statusSchema = turnStatusJsonSchema();
    this.log.info(
      {
        agent: job.agent,
        scope: job.scope,
        thread: job.thread,
        channel: job.channel,
        place: job.place,
        session,
        newSession,
      },
      "turn starting",
    );

    const events: AgentEvent[] = [];
    const collect = (event: AgentEvent): void => {
      events.push(event);
      onEvent(event);
    };
    this.imagePlaces.set(job.turnId, {
      cwd: workspace.cwd,
      roots: [workspace.cwd, home, tmpdir()],
    });
    let result: TurnResult;
    // Whether the CLI may have started the session, which the outcome then reports for the next
    // turn; one it never started is not recorded, so the next turn starts its own.
    let started = true;
    try {
      if (control.stopped) {
        // Stopped while its workspace was being prepared: the CLI never starts.
        started = false;
        result = stoppedResult(events);
      } else if (job.resident !== undefined && backend.startResident !== undefined) {
        result = await this.runResident(backend, spec, job, {
          session,
          newSession,
          instructions,
          prompt,
          limits,
          statusSchema,
          onEvent: collect,
          control,
        });
      } else {
        result = await backend.runTurn(
          {
            spec,
            session,
            newSession,
            prompt,
            instructions,
            mcp: job.mcp,
            limits,
            statusSchema,
            costSoFarUsd: job.costSoFarUsd,
            ...(job.usageSoFar === undefined ? {} : { usageSoFar: job.usageSoFar }),
          },
          collect,
          control,
        );
      }
    } catch (error) {
      // An adapter throws when its CLI could not open the session, or had ended before the turn,
      // and marks a failure a minute may cure, before any model call, as such.
      started = false;
      result = {
        events,
        finalText: "",
        usage: ZERO_USAGE,
        costUsd: 0,
        status: null,
        exitReason: "error",
        error: error instanceof Error ? error.message : String(error),
        ...(error instanceof ResumeError ? { resumeFailed: error.failure } : {}),
        ...(error instanceof TransientError ? { transient: true } : {}),
      };
    }
    this.imagePlaces.delete(job.turnId);
    await this.imageFolders.remove(job.turnId).catch((error: unknown) => {
      this.log.warn(
        { turnId: job.turnId, error: describeError(error) },
        "could not remove the images the turn opened",
      );
    });
    // A turn the user stopped ended because of it, however its CLI reported the end.
    if (control.stopped && result.exitReason !== "completed") {
      result = { ...result, exitReason: "stopped" };
    }
    if (result.status?.memoryUpdated === true) {
      // The citizen's warm processes started with the memory this turn changed; each restarts at
      // its next turn, not mid-turn, on the instructions that job carries. The session itself keeps
      // the instructions it began with, so the server's prompt carries a change (`TurnHost.openTurn`).
      for (const [key, warm] of this.residents) {
        if (key.startsWith(`${job.agent}/`)) {
          warm.stale = true;
        }
      }
    }
    if (result.resumeFailed !== undefined) {
      this.log.warn(
        {
          agent: job.agent,
          scope: job.scope,
          thread: job.thread,
          channel: job.channel,
          place: job.place,
          session,
          resumeFailed: result.resumeFailed,
          error: result.error,
        },
        "the CLI could not resume the session",
      );
    }
    const { work, stuck } = await this.handBack(job, workspace);
    const leftovers = workspace.own && (await this.leftoversIn(workspace.cwd));
    this.log.info(
      {
        agent: job.agent,
        scope: job.scope,
        thread: job.thread,
        channel: job.channel,
        place: job.place,
        exitReason: result.exitReason,
      },
      "turn finished",
    );
    return {
      exitReason: result.exitReason,
      status: result.status,
      error: result.error ?? null,
      usage: result.usage,
      costUsd: result.costUsd,
      ...(result.sessionCostUsd === undefined ? {} : { sessionCostUsd: result.sessionCostUsd }),
      ...(result.sessionUsage === undefined ? {} : { sessionUsage: result.sessionUsage }),
      ...(result.contextTokens === undefined ? {} : { contextTokens: result.contextTokens }),
      session: result.session ?? (started ? session : job.session),
      ...(result.resumeFailed === undefined ? {} : { resumeFailed: result.resumeFailed }),
      ...(result.transient === true && result.exitReason === "error" ? { transient: true } : {}),
      model: result.model ?? null,
      work,
      leftovers,
      ...(stuck.length === 0 ? {} : { stuck }),
      ...(result.quota === undefined ? {} : { quota: result.quota }),
    };
  }

  /** Whether a worktree holds work no branch does; unreadable counts as nothing. */
  private async leftoversIn(worktree: string): Promise<boolean> {
    try {
      return holdsLeftovers(await this.git.worktreeState(worktree));
    } catch {
      return false;
    }
  }

  /** The conversations' workspaces this runner holds, which it reports when its stream opens. */
  async held(): Promise<HeldWorkspace[]> {
    return (await this.findHeld()).map((found) => found.held);
  }

  /**
   * Removes every citizen's workspace for a conversation that ended, but those a turn still uses,
   * which its end removes, and those holding work on no branch, which are kept for a closing turn.
   */
  async sweep(
    conversation: WorkspaceConversation,
    busy: (held: HeldWorkspace) => boolean,
  ): Promise<SweepResult> {
    const kept: HeldWorkspace[] = [];
    for (const found of await this.findHeld()) {
      if (!sameConversation(found.held.conversation, conversation) || busy(found.held)) {
        continue;
      }
      const { repo } = found;
      if (repo === null) {
        // A scratch folder is never kept, as the turn contract says.
        await rm(found.dir, { recursive: true, force: true });
        this.log.info({ ...found.held, by: "sweep" }, "removed workspace");
        continue;
      }
      const keep = await this.withProjectLock(repo, async () => {
        if (holdsLeftovers(await this.git.worktreeState(found.dir))) {
          return true;
        }
        await this.git.removeWorktree(this.layout.repo(repo), found.dir);
        return false;
      });
      if (keep) {
        kept.push(found.held);
      } else {
        this.log.info({ ...found.held, by: "sweep" }, "removed workspace");
      }
    }
    if (kept.length > 0) {
      this.log.info({ conversation, kept: kept.map((each) => each.agent) }, "kept workspaces");
    }
    return { kept };
  }

  /**
   * Sends a project's repository on its way to another runner: refused, before anything leaves,
   * while a worktree of the project holds work no branch does or the repository is larger than a
   * move carries; otherwise every branch and tag goes to the move's repository on the server, and
   * the answer lists them at their objects. Nothing here changes: the copy stays until the board
   * has recorded the move and asks for a release.
   */
  async exportProject(request: ProjectExport, remote: MoveRemote): Promise<ProjectExported> {
    const { repo, move } = request;
    return this.withProjectLock(repo.slug, async () => {
      const repoDir = await this.repoHere(repo.slug);
      if (repoDir === null) {
        throw new Error(`${repo.slug} has no repository on this runner`);
      }
      const held: HeldWork[] = [];
      for (const each of await this.projectWorktrees(repo.slug)) {
        const state = await this.git.worktreeState(each.dir);
        if (holdsLeftovers(state)) {
          held.push({
            agent: each.agent,
            conversation: each.conversation,
            uncommitted: state.uncommitted.total,
            onNoBranch: state.onNoBranch.total,
          });
        }
      }
      const bytes = await this.git.objectBytes(repoDir);
      if (held.length > 0 || bytes > MOVE_PACK_LIMIT_BYTES) {
        return { ok: false, held, bytes };
      }
      const refs = await this.git.refs(repoDir);
      await this.git.pushEverything(
        repoDir,
        remote.url(move),
        moveAuth(remote, move),
        moveTransferMs(bytes),
      );
      this.log.info(
        { project: repo.slug, move, refs: Object.keys(refs).length, bytes },
        "sent a project's repository to the board for a move",
      );
      return { ok: true, refs, bytes };
    });
  }

  /**
   * Takes a project's repository arriving from another runner: refused while this runner holds a
   * worktree of the project, from an earlier stay; put together beside `repos/` and moved into
   * place only once every branch and tag is here, the project's remote answers a fetch, and, for a
   * project that lands through pull requests, `gh` is signed in. A clone left with no worktrees, by
   * a move the board never recorded, is replaced.
   */
  async importProject(request: ProjectImport, remote: MoveRemote): Promise<ProjectImported> {
    const { repo, move } = request;
    return this.withProjectLock(repo.slug, async () => {
      const there = await this.projectWorktrees(repo.slug);
      if (there.length > 0) {
        throw new Error(
          `this runner still holds ${there.length} worktree(s) of ${repo.slug} (${[...new Set(there.map((each) => each.agent))].join(", ")}) from an earlier stay; remove them first`,
        );
      }
      const staging = this.layout.incoming(repo.slug);
      try {
        await this.git.cloneEverything(
          remote.url(move),
          moveAuth(remote, move),
          staging,
          repo,
          moveTransferMs(request.bytes ?? MOVE_PACK_LIMIT_BYTES),
        );
        if (
          request.pullRequests &&
          this.pulls.signedIn !== undefined &&
          !(await this.pulls.signedIn())
        ) {
          throw new Error(
            "gh is not signed in to GitHub on this runner, and the project lands through pull requests",
          );
        }
        const target = this.layout.repo(repo.slug);
        await rm(target, { recursive: true, force: true });
        await rename(staging, target);
        this.fetched.delete(repo.slug);
        const refs = await this.git.refs(target);
        this.log.info(
          { project: repo.slug, move, refs: Object.keys(refs).length },
          "took a project's repository from another runner",
        );
        return { refs };
      } finally {
        await rm(staging, { recursive: true, force: true });
      }
    });
  }

  /**
   * Removes this runner's copy of a project that lives on another runner now: the warm sessions of
   * its conversations, every worktree of it, and its clone.
   */
  async releaseProject(slug: Name): Promise<ProjectReleased> {
    const warm = [...this.residents.keys()].filter((key) => key.split("/")[1] === slug);
    for (const key of warm) {
      await this.closeResident(key, "the project moved to another runner");
    }
    return this.withProjectLock(slug, async () => {
      const worktrees = await this.projectWorktrees(slug);
      for (const each of worktrees) {
        await rm(each.dir, { recursive: true, force: true });
      }
      const repoDir = this.layout.repo(slug);
      const clone = await exists(path.join(repoDir, ".git"));
      await rm(repoDir, { recursive: true, force: true });
      this.fetched.delete(slug);
      this.rewritten.delete(slug);
      this.unguarded.delete(slug);
      this.log.info(
        { project: slug, worktrees: worktrees.length, clone },
        "removed a project that moved to another runner",
      );
      return { worktrees: worktrees.length, clone };
    });
  }

  /**
   * Every worktree of a project here, by the clone its `.git` points into, whether or not the
   * clone is still there: each citizen's own on `agent/<name>`, and those of its conversations.
   */
  private async projectWorktrees(
    slug: Name,
  ): Promise<Array<{ dir: string; agent: Name; conversation: WorkspaceConversation | null }>> {
    const found: Array<{ dir: string; agent: Name; conversation: WorkspaceConversation | null }> =
      [];
    const worktrees = path.join(this.layout.root, "worktrees");
    for (const agent of await dirs(worktrees)) {
      const mine = path.join(worktrees, agent);
      const own = path.join(mine, slug);
      if ((await this.repoOf(own)) === slug) {
        found.push({ dir: own, agent, conversation: null });
      }
      for (const kind of [".tasks", ".threads"]) {
        for (const id of await dirs(path.join(mine, kind))) {
          const dir = path.join(mine, kind, id);
          if ((await this.repoOf(dir)) === slug) {
            found.push({ dir, agent, conversation: { kind: "thread", id } });
          }
        }
      }
      for (const name of await dirs(path.join(mine, ".channels", slug))) {
        found.push({
          dir: path.join(mine, ".channels", slug, name),
          agent,
          conversation: { kind: "channel", scope: slug, name },
        });
      }
    }
    return found;
  }

  /**
   * Every conversation's own workspace here: tasks', threads', and channels' worktrees, and the
   * folders of threads, channels, and projects' channels outside projects in the homes' scratch
   * folders.
   */
  private async findHeld(): Promise<Found[]> {
    const found: Found[] = [];
    const add = (held: HeldWorkspace, dir: string, repo: Name | null): void => {
      const parsed = HeldWorkspaceSchema.safeParse(held);
      if (parsed.success) {
        found.push({ held: parsed.data, dir, repo });
      }
    };
    const worktrees = path.join(this.layout.root, "worktrees");
    for (const agent of await dirs(worktrees)) {
      const mine = path.join(worktrees, agent);
      for (const kind of [".tasks", ".threads"]) {
        for (const id of await dirs(path.join(mine, kind))) {
          const dir = path.join(mine, kind, id);
          const repo = await this.repoOf(dir);
          if (repo !== null) {
            add({ agent, scope: repo, conversation: { kind: "thread", id } }, dir, repo);
          }
        }
      }
      for (const slug of await dirs(path.join(mine, ".channels"))) {
        for (const name of await dirs(path.join(mine, ".channels", slug))) {
          const dir = path.join(mine, ".channels", slug, name);
          add(
            { agent, scope: slug, conversation: { kind: "channel", scope: slug, name } },
            dir,
            slug,
          );
        }
      }
    }
    const agents = path.join(this.layout.root, "agents");
    for (const agent of await dirs(agents)) {
      const scratch = path.join(agents, agent, HOME_SCRATCH);
      for (const id of await dirs(path.join(scratch, ".threads"))) {
        add(
          { agent, scope: SOCIETY_SCOPE, conversation: { kind: "thread", id } },
          path.join(scratch, ".threads", id),
          null,
        );
      }
      for (const name of await dirs(path.join(scratch, ".channels"))) {
        add(
          {
            agent,
            scope: SOCIETY_SCOPE,
            conversation: { kind: "channel", scope: SOCIETY_SCOPE, name },
          },
          path.join(scratch, ".channels", name),
          null,
        );
      }
      for (const project of await dirs(path.join(scratch, ".places"))) {
        add(
          { agent, scope: SOCIETY_SCOPE, conversation: { kind: "place", project } },
          path.join(scratch, ".places", project),
          null,
        );
      }
    }
    return found;
  }

  /** The project a worktree belongs to, from the repository its `.git` file points into. */
  private async repoOf(worktree: string): Promise<Name | null> {
    try {
      const pointer = (await readFile(path.join(worktree, ".git"), "utf8")).trim();
      const gitdir = pointer.startsWith("gitdir: ") ? pointer.slice("gitdir: ".length) : null;
      if (gitdir === null) {
        return null;
      }
      const repos = path.dirname(this.layout.repo("x"));
      const [slug] = path.relative(repos, path.resolve(worktree, gitdir)).split(path.sep);
      return slug === undefined || slug === ".." || slug === "" ? null : slug;
    } catch {
      return null;
    }
  }

  /**
   * Guards the default branch of a project the board lands tasks on, and puts away what a refused
   * move of it left in the clone; lifts the guard from one it does not, since there merging is the
   * agents' own business, and so may be under way in the clone.
   */
  private async guard(repoDir: string, repo: ProjectRepo): Promise<void> {
    if (repo.boardLands && (await this.git.tidyClone(repoDir))) {
      this.log.warn(
        { project: repo.slug },
        "put away what was left in the clone, such as a refused merge into the default branch; git stash list has it",
      );
    }
    const guard = await this.git.guardDefaultBranch(
      repoDir,
      repo.boardLands ? repo.defaultBranch : null,
    );
    if (!guard.ok) {
      if (!this.unguarded.has(repo.slug)) {
        this.unguarded.add(repo.slug);
        this.log.warn(
          { project: repo.slug, reason: guard.reason },
          "cannot guard the default branch",
        );
      }
      return;
    }
    this.unguarded.delete(repo.slug);
    if (guard.clearedHooksPath !== null) {
      this.log.warn(
        { project: repo.slug, hooksPath: guard.clearedHooksPath },
        "cleared core.hooksPath from the clone, which kept git from running the default branch's guard; the hooks it named no longer run",
      );
    }
    if (guard.movedHooks.length > 0) {
      this.log.warn(
        { project: repo.slug, hooks: guard.movedHooks },
        "moved hooks that were not the runner's aside as <name>.replaced (or .replaced-2 and on), so that git runs the default branch's guard in their place",
      );
    }
  }

  /**
   * Fetches the project's remote, at most once per interval, and moves the local branches that
   * follow it. A failed fetch is reported until a later one succeeds, and a move to a rewritten
   * default branch until a turn is told, since a landing may make it; nothing here fails a turn.
   */
  private async syncRemote(repoDir: string, repo: ProjectRepo, force = false): Promise<RemoteSync> {
    if (repo.origin === null) {
      return {};
    }
    const now = Date.now();
    const last = this.fetched.get(repo.slug);
    const fetch = force || last === undefined || now - last.at >= this.fetchIntervalMs;
    try {
      const sync = await this.git.syncRemote(repoDir, repo.defaultBranch, fetch);
      if (fetch) {
        this.fetched.set(repo.slug, { at: now, error: sync.fetchError });
      }
      if (sync.rewritten !== undefined) {
        const { from, to } = sync.rewritten;
        this.log.warn(
          { project: repo.slug, branch: repo.defaultBranch, from, to },
          "moved the default branch to the remote's rewritten one, since the remote had held every commit it had",
        );
        const untold = this.rewritten.get(repo.slug);
        this.rewritten.set(repo.slug, { from: untold?.from ?? from, to });
      }
      const error = this.fetched.get(repo.slug)?.error;
      const rewritten = this.rewritten.get(repo.slug);
      return {
        ...sync,
        ...(error === undefined ? {} : { fetchError: error }),
        ...(rewritten === undefined ? {} : { rewritten }),
      };
    } catch (error) {
      this.log.warn({ project: repo.slug, error: String(error) }, "could not follow the remote");
      return {};
    }
  }

  /**
   * A conversation's own workspace goes once its task or thread has ended or its channel or its
   * project was archived: a task's work is on its branch, and a thread's, a channel's, or a
   * project's channels' was told to go somewhere that lasts.
   */
  async dropWorkspace(job: TurnJob): Promise<void> {
    const { workspace } = job;
    try {
      const removed = {
        agent: job.agent,
        scope: job.scope,
        thread: job.thread,
        channel: job.channel,
        place: job.place,
        by: "turn end",
      };
      if (workspace.kind === "home") {
        const scratch = this.ownScratch(job.agent, workspace);
        if (scratch !== null) {
          await rm(scratch, { recursive: true, force: true });
          this.log.info(removed, "removed workspace");
        }
        return;
      }
      const worktree =
        workspace.kind === "task"
          ? this.layout.taskWorktree(job.agent, workspace.taskId)
          : this.ownWorktree(job.agent, workspace);
      if (worktree !== null) {
        await this.withProjectLock(workspace.repo.slug, () =>
          this.git.removeWorktree(this.layout.repo(workspace.repo.slug), worktree),
        );
        this.log.info(removed, "removed workspace");
      }
    } catch (error) {
      this.log.warn(
        {
          agent: job.agent,
          thread: job.thread,
          channel: job.channel,
          place: job.place,
          error: String(error),
        },
        "could not remove an ended conversation's workspace",
      );
    }
  }

  /**
   * The folder of a thread's, a channel's, or a project's channels' conversation outside projects,
   * under the home's scratch folder, or null for the home conversation, which works in the scratch
   * folder itself.
   */
  private ownScratch(
    agent: Name,
    workspace: {
      thread?: string | undefined;
      channel?: Name | undefined;
      place?: Name | undefined;
    },
  ): string | null {
    const scratch = path.join(this.layout.agent(agent), HOME_SCRATCH);
    if (workspace.thread !== undefined) {
      return path.join(scratch, ".threads", workspace.thread);
    }
    if (workspace.channel !== undefined) {
      return path.join(scratch, ".channels", workspace.channel);
    }
    return workspace.place === undefined ? null : path.join(scratch, ".places", workspace.place);
  }

  /** The worktree of a thread's or a channel's conversation in a project, or null for the home's. */
  private ownWorktree(
    agent: Name,
    workspace: { repo: { slug: Name }; thread?: string | undefined; channel?: Name | undefined },
  ): string | null {
    if (workspace.thread !== undefined) {
      return this.layout.threadWorktree(agent, workspace.thread);
    }
    return workspace.channel === undefined
      ? null
      : this.layout.channelWorktree(agent, workspace.repo.slug, workspace.channel);
  }

  /** The project's default branch in its clone here, with a warning when it had to be restored. */
  private async ensureDefaultBranch(repoDir: string, repo: ProjectRepo): Promise<void> {
    const restored = await this.git.ensureDefaultBranch(repoDir, repo);
    if (restored !== null) {
      this.log.warn({ project: repo.slug, detail: restored }, "restored a deleted default branch");
    }
  }

  /** Lands a task: merges its branch into the default branch of the project's repository here. */
  async land(request: LandRequest): Promise<MergeOutcome> {
    return this.withProjectLock(request.repo.slug, async () => {
      const repoDir = await this.git.ensureRepo(request.repo, this.layout.repo(request.repo.slug));
      await this.ensureDefaultBranch(repoDir, request.repo);
      await this.guard(repoDir, request.repo);
      await this.syncRemote(repoDir, request.repo);
      if (request.pullRequest !== undefined) {
        return this.landPullRequest(repoDir, request, request.pullRequest);
      }
      if (!(await this.git.branchExists(repoDir, request.branch))) {
        return { ok: true, detail: "nothing to land, since the task left no branch" };
      }
      const base = request.repo.defaultBranch;
      const { beyond, own, broughtBack } = await this.git.branchWork(repoDir, request.branch, base);
      if (beyond.total > 0 && own.total === 0 && !broughtBack) {
        // Merging it would bring back what the remote dropped.
        await this.git.followBase(repoDir, request.branch, base);
        return { ok: true, detail: "nothing to land, since nobody worked on the task's branch" };
      }
      return this.git.merge(repoDir, base, request.branch);
    });
  }

  /**
   * Merges a `ghpr` task's pull request on GitHub with the merge commit's subject and body its
   * agent gave, once it is open, into the default branch, and holds the task branch's files, so
   * what lands is the task's work; GitHub refuses the merge if the pull request moved on since.
   * The head branch goes once merged, by the board or by hand before it, unless it is a fork's,
   * and the clone follows the remote.
   */
  private async landPullRequest(
    repoDir: string,
    request: LandRequest,
    pull: NonNullable<LandRequest["pullRequest"]>,
  ): Promise<MergeOutcome> {
    const base = request.repo.defaultBranch;
    let pr: PullRequestState;
    try {
      pr = await this.pulls.view(pull.url);
    } catch (error) {
      return { ok: false, detail: `GitHub did not show ${pull.url}: ${describeError(error)}` };
    }
    const named = `pull request #${pr.number} (${pull.url})`;
    if (pr.state === "MERGED") {
      await this.dropHeadBranch(pull.url, pr, base);
      await this.syncRemote(repoDir, request.repo, true);
      return {
        ok: true,
        detail: `${named} was merged already${pr.mergeCommit === null ? "" : ` as ${pr.mergeCommit.slice(0, 7)}`}`,
      };
    }
    if (pr.state === "CLOSED") {
      return { ok: false, detail: `${named} is closed without being merged` };
    }
    if (pr.baseRefName !== base) {
      return { ok: false, detail: `${named} merges into ${pr.baseRefName}, not ${base}` };
    }
    if (!(await this.git.branchExists(repoDir, request.branch))) {
      return {
        ok: false,
        detail: `${request.branch} does not exist, so ${named} cannot be checked`,
      };
    }
    let head: string;
    try {
      head = await this.git.fetchPullHead(repoDir, pr.number);
    } catch (error) {
      return { ok: false, detail: `could not fetch ${named}: ${describeError(error)}` };
    }
    if (!(await this.git.sameTree(repoDir, head, request.branch))) {
      return {
        ok: false,
        detail: `${named} does not hold the same files as ${request.branch}; push the task's work to its branch, then finish the last stage again`,
      };
    }
    try {
      await this.pulls.merge(pull.url, head, {
        subject: pull.subject ?? pr.title,
        body: pull.body ?? "",
      });
    } catch (error) {
      return { ok: false, detail: `GitHub did not merge ${named}: ${describeError(error)}` };
    }
    const merged = await this.pulls.view(pull.url).catch(() => null);
    await this.dropHeadBranch(pull.url, pr, base);
    await this.syncRemote(repoDir, request.repo, true);
    const commit = merged?.mergeCommit ?? null;
    return {
      ok: true,
      detail: `merged ${named} into ${base}${commit === null ? "" : ` as ${commit.slice(0, 7)}`}`,
    };
  }

  /**
   * Closes an abandoned task's pull request on GitHub with the board's comment and deletes its
   * branch, which GitHub can restore from the pull request's page. One closed already loses only
   * its branch, and one merged already is left as it is.
   */
  async closePullRequest(request: CloseRequest): Promise<MergeOutcome> {
    let pr: PullRequestState;
    try {
      pr = await this.pulls.view(request.url);
    } catch (error) {
      return { ok: false, detail: `GitHub did not show ${request.url}: ${describeError(error)}` };
    }
    const named = `pull request #${pr.number} (${request.url})`;
    if (pr.state === "MERGED") {
      return { ok: true, detail: `${named} was merged already, so it stays as it is` };
    }
    if (pr.state === "OPEN") {
      try {
        await this.pulls.close(request.url, request.comment);
      } catch (error) {
        return { ok: false, detail: `GitHub did not close ${named}: ${describeError(error)}` };
      }
    }
    await this.dropHeadBranch(request.url, pr, request.repo.defaultBranch);
    return {
      ok: true,
      detail: pr.state === "OPEN" ? `closed ${named}` : `${named} was closed already`,
    };
  }

  /**
   * Deletes a merged or closed pull request's branch on GitHub, unless it is a fork's or the
   * default branch itself; a branch already gone, as when GitHub deletes merged branches by
   * itself, is only logged, since the pull request has ended either way.
   */
  private async dropHeadBranch(url: string, pr: PullRequestState, base: string): Promise<void> {
    if (pr.isCrossRepository || pr.headRefName === base) {
      return;
    }
    await this.pulls.deleteBranch(url, pr.headRefName).catch((error: unknown) => {
      this.log.warn(
        { url, branch: pr.headRefName, error: describeError(error) },
        "could not delete a pull request's branch",
      );
    });
  }

  /**
   * One path on a branch of a project's repository here. Null when the project's repository is not
   * here, or the branch or the path does not exist; git would otherwise look for a repository
   * above the runner's data directory.
   */
  async readBranch(read: BranchRead): Promise<BranchFile | null> {
    const repoDir = await this.repoHere(read.repo.slug);
    return repoDir === null
      ? null
      : this.git.readBranch(repoDir, read.branch, read.path, BRANCH_FILE_LIMIT_BYTES);
  }

  /** What a branch of a project's repository here changed, or null when there is none. */
  async branchChanges(read: BranchChangesRead): Promise<BranchChanges | null> {
    const repoDir = await this.repoHere(read.repo.slug);
    if (repoDir === null) {
      return null;
    }
    // Counted from the default branch, which a project moved to another may not have here yet.
    await this.withProjectLock(read.repo.slug, () => this.ensureDefaultBranch(repoDir, read.repo));
    return this.git.branchChanges(
      repoDir,
      read.branch,
      read.repo.defaultBranch,
      BRANCH_CHANGES_LIMIT,
    );
  }

  /** What a branch of a project's repository here did to one file, counted as its changes are. */
  async branchDiff(read: BranchDiffRead): Promise<BranchFileDiff | null> {
    const repoDir = await this.repoHere(read.repo.slug);
    if (repoDir === null) {
      return null;
    }
    await this.withProjectLock(read.repo.slug, () => this.ensureDefaultBranch(repoDir, read.repo));
    return this.git.branchDiff(
      repoDir,
      read.branch,
      read.repo.defaultBranch,
      read.path,
      BRANCH_PATCH_LIMIT_CHARS,
    );
  }

  /** A project's repository on this runner, or null when it has none. */
  private async repoHere(slug: Name): Promise<string | null> {
    try {
      await access(path.join(this.layout.repo(slug), ".git"));
      return this.layout.repo(slug);
    } catch {
      return null;
    }
  }

  /**
   * The image a turn running here names for `upload_image`, from its worktree, its citizen's home,
   * or the system temp folder; null when no such turn's CLI is running here.
   */
  async readImage(read: TurnImageRead): Promise<TurnImage | null> {
    const places = this.imagePlaces.get(read.turnId);
    return places === undefined ? null : readTurnImage(read.path, places);
  }

  /**
   * Writes an image the board sent for `read_image` into a folder of the turn's own in the system
   * temp folder, removed as the turn ends, and answers the file's path; null when no such turn's
   * CLI is running here, or it ended while the image was written.
   */
  async writeImage(write: TurnImageWrite): Promise<TurnImageFile | null> {
    if (!this.imagePlaces.has(write.turnId)) {
      return null;
    }
    try {
      const file = await this.imageFolders.write(write);
      if (this.imagePlaces.has(write.turnId)) {
        return { path: file };
      }
    } catch (error) {
      if (this.imagePlaces.has(write.turnId)) {
        throw error;
      }
    }
    // The turn ended meanwhile, and its folder goes with it if its end did not take it.
    await this.imageFolders.remove(write.turnId);
    return null;
  }

  async models(cli: CliKind): Promise<ModelOption[]> {
    const backend = this.backends[cli];
    return backend?.listModels === undefined ? [] : backend.listModels();
  }

  /** A CLI's plan quota, read without a turn; null when its adapter cannot read one. */
  async quota(cli: CliKind): Promise<CliQuota | null> {
    const backend = this.backends[cli];
    return backend?.readQuota === undefined ? null : backend.readQuota();
  }

  /** Lets every warm session go: called on shutdown. */
  async close(): Promise<void> {
    await Promise.all([...this.residents.keys()].map((key) => this.closeResident(key, "shutdown")));
  }

  /**
   * Makes sure of the project's repository and the worktree a turn runs in: the pair's own for its
   * home conversation; for a task's conversation, one of its own on the task's branch; for a
   * proposal's, a topic's, or a channel's, one of its own detached at the pair's branch. A
   * society-scope turn runs in the scratch folder of the agent's home, a thread's, a channel's, or
   * a project's channels' in a folder of its own there.
   */
  private async prepare(job: TurnJob, home: string): Promise<Workspace> {
    const { workspace } = job;
    if (workspace.kind === "home") {
      // Outside any project a turn works in its home's scratch folder, which is never committed,
      // so what its tools leave behind stays on this machine; memory and skills sit beside it.
      const cwd = this.ownScratch(job.agent, workspace) ?? path.join(home, HOME_SCRATCH);
      await mkdir(cwd, { recursive: true });
      return {
        cwd,
        repoDir: home,
        handBack: null,
        taskBranch: null,
        report: null,
        own: false,
      };
    }
    const { repo } = workspace;
    const base = repo.defaultBranch;
    return this.withProjectLock(repo.slug, async () => {
      const repoDir = await this.git.ensureRepo(repo, this.layout.repo(repo.slug));
      await this.ensureDefaultBranch(repoDir, repo);
      await this.guard(repoDir, repo);
      const remote = await this.syncRemote(repoDir, repo);
      this.rewritten.delete(repo.slug);
      if (workspace.kind === "task") {
        const branch = taskBranch(workspace.taskId);
        await this.git.ensureBranch(repoDir, branch, base);
        await this.git.followBase(repoDir, branch, base);
        // The stage's holder has the branch to itself; anyone else's turn works beside it.
        const holder =
          workspace.holder === undefined || workspace.holder === job.agent
            ? null
            : workspace.holder;
        const cwd = await this.git.ensureTaskWorktree(
          repoDir,
          this.layout.taskWorktree(job.agent, workspace.taskId),
          branch,
          base,
          holder === null,
        );
        const state = await this.git.worktreeState(cwd);
        const report: WorkspaceReport = {
          defaultBranch: base,
          remote,
          worktree: {
            kind: "task",
            branch,
            atTip: state.head === (await this.git.head(repoDir, branch)),
            holder,
            work: await this.git.branchWork(repoDir, branch, base),
            beyond: await this.git.beyondBranch(cwd, branch, base),
            state,
            behind: await this.git.ahead(repoDir, branch, base, LISTED),
          },
        };
        return { cwd, repoDir, handBack: { to: null }, taskBranch: branch, report, own: true };
      }
      const own = `agent/${job.agent}`;
      const pairWorktree = await this.git.ensureWorktree(
        repoDir,
        this.layout.worktree(job.agent, repo.slug),
        own,
        base,
      );
      // Every task in play gets its branch before the turn, so a holder only has to switch to it,
      // and one nobody has worked on yet starts from the default branch as it is now.
      for (const branch of workspace.branches) {
        await this.git.ensureBranch(repoDir, branch, base);
        await this.git.followBase(repoDir, branch, base);
      }
      const ownWorktree = this.ownWorktree(job.agent, workspace);
      if (ownWorktree === null) {
        const before = await this.git.worktreeState(pairWorktree);
        const moved = before.branch === own && (await this.git.followWorktree(pairWorktree, base));
        const report: WorkspaceReport = {
          defaultBranch: base,
          remote,
          worktree: {
            kind: "home",
            branch: own,
            state: moved ? await this.git.worktreeState(pairWorktree) : before,
            work: await this.git.branchWork(repoDir, own, base),
            moved,
            behind: await this.git.ahead(pairWorktree, "HEAD", base, LISTED),
          },
        };
        return {
          cwd: pairWorktree,
          repoDir,
          handBack: { to: own },
          taskBranch: null,
          report,
          own: false,
        };
      }
      const cwd = await this.git.ensureThreadWorktree(repoDir, ownWorktree, base);
      const moved = await this.git.refreshDetached(cwd, base);
      const report: WorkspaceReport = {
        defaultBranch: base,
        remote,
        worktree: {
          kind: "own",
          state: await this.git.worktreeState(cwd),
          moved,
          behind: await this.git.ahead(cwd, "HEAD", base, LISTED),
        },
      };
      return { cwd, repoDir, handBack: { to: null }, taskBranch: null, report, own: true };
    });
  }

  /**
   * Commits what the turn left on a task branch and returns the worktree to the agent's own
   * branch, or for a task's own worktree detaches it, which frees the branch for the next holder,
   * then moves the branch on to what the task's worktrees committed beside it. Reports the task
   * branch the turn left work on, with its commit, and the commits the branch could not take.
   */
  private async handBack(
    job: TurnJob,
    workspace: Workspace,
  ): Promise<{ work: TurnWork | null; stuck: StuckWork[] }> {
    const { agent } = job;
    if (workspace.handBack === null || job.workspace.kind === "home") {
      return { work: null, stuck: [] };
    }
    try {
      const handed = await this.git.handBack(workspace.cwd, workspace.handBack.to, {
        name: agent,
        email: `${agent}@stellaris.local`,
      });
      if (handed?.committed === true) {
        this.log.info({ agent, branch: handed.branch }, "committed work left at the end of a turn");
      }
      const branch = handed?.branch ?? workspace.taskBranch;
      if (branch === null) {
        return { work: null, stuck: [] };
      }
      const stuck = await this.settle(job.workspace.repo, workspace.repoDir, branch);
      const head = await this.git.head(workspace.repoDir, branch);
      return { work: head === null ? null : { branch, head }, stuck };
    } catch (error) {
      this.log.warn({ agent, error: String(error) }, "could not hand the worktree back");
      return { work: null, stuck: [] };
    }
  }

  /**
   * Moves a task's branch on to what the task's worktrees here committed beyond it, as a turn does
   * that worked detached because another turn had the branch or another citizen held the stage,
   * leaving out worktrees whose turn's CLI still runs. Answers the commits it cannot take that
   * were not told before.
   */
  private async settle(repo: ProjectRepo, repoDir: string, branch: string): Promise<StuckWork[]> {
    const taskId = branch.slice("task/".length);
    const running = new Set([...this.imagePlaces.values()].map((places) => places.cwd));
    const owners = new Map<string, Name>();
    for (const agent of await dirs(path.join(this.layout.root, "worktrees"))) {
      const dir = path.resolve(this.layout.taskWorktree(agent, taskId));
      if (!running.has(dir) && (await exists(path.join(dir, ".git")))) {
        owners.set(dir, agent);
      }
    }
    const settled = await this.withProjectLock(repo.slug, () =>
      this.git.settleTaskBranch(repoDir, branch, repo.defaultBranch, [...owners.keys()]),
    );
    if (settled.moved !== null) {
      this.log.info(
        { branch, to: settled.moved },
        "moved a task's branch on to commits made beside it",
      );
    }
    const told: StuckWork[] = [];
    for (const [dir, agent] of owners) {
      const stuck = settled.stuck.find((each) => each.worktree === dir);
      if (stuck === undefined) {
        this.stuckTold.delete(dir);
      } else if (this.stuckTold.get(dir) !== stuck.head) {
        this.stuckTold.set(dir, stuck.head);
        told.push({
          branch,
          agent,
          commits: [...stuck.commits.items],
          total: stuck.commits.total,
        });
      }
    }
    if (told.length > 0) {
      this.log.warn(
        { branch, stuck: told.map((each) => each.agent) },
        "commits beside a task's branch it cannot take",
      );
    }
    return told;
  }

  /**
   * One turn on a warm session: start it on first use, run the prompt, then either keep it warm
   * until the idle timeout or recycle it when its citizen's memory changed or the turn failed. A session given another
   * token, model, or instructions than it started with starts afresh, since the CLI read them at its
   * start and a compaction puts its instructions back, and so does one whose job names no session,
   * since the server dropped the one it was warm on, or another CLI, whose backend hosts its own.
   */
  private async runResident(
    backend: AgentBackend,
    spec: AgentSpec,
    job: TurnJob,
    input: {
      session: string;
      newSession: boolean;
      instructions: string;
      prompt: string;
      limits: { timeoutMs: number | null; maxTurns: number | null };
      statusSchema: Record<string, unknown>;
      onEvent: (event: AgentEvent) => void;
      control: TurnControl;
    },
  ): Promise<TurnResult> {
    const resident = job.resident;
    if (backend.startResident === undefined || resident === undefined) {
      throw new Error("backend cannot host resident sessions");
    }
    const instructions = job.instructionsHash ?? input.instructions;
    const warm = this.residents.get(resident.key);
    if (
      warm !== undefined &&
      (warm.cli !== job.cli ||
        warm.model !== spec.model ||
        warm.effort !== spec.effort ||
        warm.token !== job.mcp.token ||
        warm.instructions !== instructions ||
        warm.stale ||
        input.newSession)
    ) {
      await this.closeResident(
        resident.key,
        "CLI, model, effort, token, instructions, memory, or session changed",
      );
    }
    let current = this.residents.get(resident.key);
    if (current === undefined) {
      const session = await backend.startResident(
        spec,
        {
          session: input.session,
          newSession: input.newSession,
          instructions: input.instructions,
          mcp: job.mcp,
          limits: input.limits,
          statusSchema: input.statusSchema,
          costSoFarUsd: job.costSoFarUsd,
          ...(job.usageSoFar === undefined ? {} : { usageSoFar: job.usageSoFar }),
        },
        input.control,
      );
      current = {
        session,
        cli: job.cli,
        token: job.mcp.token,
        model: spec.model,
        effort: spec.effort,
        instructions,
        timer: null,
        stale: false,
      };
      this.residents.set(resident.key, current);
      this.log.info({ pair: resident.key, session: session.session }, "resident session started");
      this.onWarmChanged?.(this.warmKeys);
    }
    if (current.timer !== null) {
      clearTimeout(current.timer);
      current.timer = null;
    }
    let result: TurnResult;
    try {
      result = await current.session.runTurn(input.prompt, input.onEvent, input.control);
    } catch (error) {
      // A session whose CLI has gone throws on every later turn, and its idle timer is cleared, so
      // it goes now; the next turn starts a new process on the saved session.
      await this.closeResident(resident.key, "turn threw");
      throw error;
    }
    const stale = result.status?.memoryUpdated === true || result.exitReason !== "completed";
    if (stale) {
      // A changed memory or a broken turn means a new process next time, on the same session.
      await this.closeResident(resident.key, "instructions changed or turn failed");
    } else {
      const active = current;
      active.timer = setTimeout(() => {
        void this.closeResident(resident.key, "idle");
      }, resident.idleMs);
      active.timer.unref?.();
    }
    return { ...result, session: current.session.session };
  }

  private async closeResident(key: string, reason: string): Promise<void> {
    const resident = this.residents.get(key);
    if (resident === undefined) {
      return;
    }
    this.residents.delete(key);
    if (resident.timer !== null) {
      clearTimeout(resident.timer);
    }
    try {
      await resident.session.close();
    } catch (error) {
      this.log.warn({ pair: key, error: String(error) }, "resident session did not close cleanly");
    }
    this.log.info({ pair: key, reason }, "resident session closed");
    this.onWarmChanged?.(this.warmKeys);
  }

  /**
   * Runs `work` alone among git work on the project's repository. Two first turns once both
   * initialized the same repository, and two turns of one citizen, its home and a task's, once both
   * created the task's branch, and the second failed.
   */
  private async withProjectLock<T>(project: Name, work: () => Promise<T>): Promise<T> {
    const previous = this.projectLocks.get(project) ?? Promise.resolve();
    const run = previous.then(work, work);
    this.projectLocks.set(
      project,
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    return run;
  }

  /** Writes the CLI config files into the agent's home copy, for inspection and for CLIs driven without an SDK. */
  private async renderConfigHome(
    home: string,
    instructions: string,
    mcpUrl: string,
  ): Promise<void> {
    const claudeDir = path.join(home, ".claude");
    const codexDir = path.join(home, ".codex");
    await mkdir(claudeDir, { recursive: true });
    await mkdir(codexDir, { recursive: true });
    await writeFile(path.join(claudeDir, "CLAUDE.md"), instructions, "utf8");
    await writeFile(
      path.join(claudeDir, "board.mcp.json"),
      `${JSON.stringify(renderClaudeMcpConfig(mcpUrl), null, 2)}\n`,
      "utf8",
    );
    await writeFile(path.join(codexDir, "AGENTS.md"), instructions, "utf8");
    await writeFile(path.join(codexDir, "board.mcp.toml"), renderCodexMcpConfig(mcpUrl), "utf8");
  }
}

/** A turn stopped before its CLI started. */
function stoppedResult(events: AgentEvent[]): TurnResult {
  return {
    events,
    finalText: "",
    usage: ZERO_USAGE,
    costUsd: 0,
    status: null,
    exitReason: "stopped",
  };
}

/** The outcome of a turn that never reached its CLI, which started no session. */
function failed(session: string | null, error: string): TurnOutcome {
  return {
    exitReason: "error",
    status: null,
    error,
    usage: ZERO_USAGE,
    costUsd: 0,
    session,
    model: null,
    work: null,
    leftovers: false,
  };
}
