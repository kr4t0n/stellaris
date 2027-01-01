import { setTimeout as wait } from "node:timers/promises";
import {
  conversationPart,
  RUNNER_PROTOCOL,
  sameConversation,
  sessionKey,
  workspaceConversationOf,
  type AgentEvent,
  type CliGaps,
  type CliKind,
  type CliQuota,
  type HeldWorkspace,
  type Name,
  type RunnerHelloInput,
  type RunnerMessage,
  type TranscriptEntry,
  type TurnAck,
  type TurnJob,
  type TurnOutcome,
} from "@stellaris/shared";
import { syncBoard } from "./board-sync.js";
import { RunnerClient, RunnerHttpError, unreachable } from "./client.js";
import { TurnControl } from "./control.js";
import { runnerOs } from "./enroll.js";
import { describeError } from "./errors.js";
import { TurnExecutor, type RunnerLog } from "./executor.js";
import { CliGapWatch } from "./cli-gap-watch.js";
import { CliSetupCheck, signedOutQuota } from "./cli-setup.js";
import { GitIdentityCheck } from "./git-identity.js";
import { HomeSync } from "./home.js";
import type { GitOps } from "./git.js";
import type { PullRequestOps } from "./pulls.js";
import { RunnerLayout } from "./layout.js";
import type { AgentBackend } from "./types.js";
import { TreeCopy } from "./sync.js";
import { ZERO_USAGE } from "./types.js";

export interface RunnerDaemonOptions {
  readonly client: RunnerClient;
  readonly executor: TurnExecutor;
  readonly layout: RunnerLayout;
  readonly version: string;
  /** Turns this machine runs at once, or null for no limit. */
  readonly slots: number | null;
  readonly capabilities?: readonly string[] | undefined;
  readonly log?: RunnerLog | undefined;
  /** How long to wait before connecting again after the stream ends; doubles up to 15 seconds. */
  readonly retryMs?: number | undefined;
  /** How long a turn's steps and outcome are posted again while the server is out of reach. */
  readonly postForMs?: number | undefined;
  /** The watch on the account's git identity, checked before every hello; a new one unless set. */
  readonly gitIdentity?: GitIdentityCheck | undefined;
  /**
   * The watch on the offered CLIs' programs and sign-ins, checked for the first hello unless it has
   * an answer, for a hello again only once a connection has dropped, and, for a CLI it last found
   * signed out, before a quota read and every `cliRecheckMs` while connected; none unless set.
   */
  readonly cliSetup?: CliSetupCheck | undefined;
  /** How long between checks of the CLIs last found signed out, while connected; 5 minutes unless set. */
  readonly cliRecheckMs?: number | undefined;
}

const SILENT: RunnerLog = { info() {}, warn() {}, error() {} };
const MAX_RETRY_MS = 15_000;
/** Long enough to outlast a server restart or a node's network coming back. */
const POST_FOR_MS = 15 * 60_000;
/**
 * Someone who has just signed a CLI in is looking for the board's mark to go, while a CLI nobody
 * signs in is checked for as long as the runner runs, each check starting its program for about a
 * second and agy's leaving two log files behind.
 */
const CLI_RECHECK_MS = 5 * 60_000;
/** Steps of a turn travel in small batches, so the live picture lags by at most this much. */
const EVENT_BATCH_MS = 100;

/**
 * Waits, or until `signal` aborts. The timer holds the process open: while the server is away and
 * no turn runs, it is all that does, and an unref'd one let the runner exit in its first wait.
 */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return wait(ms, undefined, signal === undefined ? {} : { signal }).catch(() => undefined);
}

/** Whether a failed call may succeed later: the server was out of reach or failed, not refused it. */
function transient(error: unknown): boolean {
  return !(error instanceof RunnerHttpError) || error.status >= 500 || error.status === 429;
}

export interface Persistence {
  /** The first wait between attempts, doubling up to 15 seconds. */
  readonly retryMs: number;
  /** How long to keep trying before giving up. */
  readonly forMs: number;
  /** Gives up at once when it aborts, as the call is to do too. */
  readonly signal?: AbortSignal | undefined;
}

/**
 * Calls until it succeeds, the server refuses, `forMs` has passed, or `signal` aborts, waiting
 * longer each time. Null when it gave up, after `onFailure` heard of every failure but an abort.
 */
export async function persist<T>(
  call: () => Promise<T>,
  { retryMs, forMs, signal }: Persistence,
  onFailure: (error: unknown) => void,
): Promise<T | null> {
  const until = Date.now() + forMs;
  let delay = retryMs;
  for (;;) {
    try {
      return await call();
    } catch (error) {
      if (signal?.aborted === true) {
        return null;
      }
      onFailure(error);
      if (!transient(error) || Date.now() + delay > until) {
        return null;
      }
      await sleep(delay, signal);
      delay = Math.min(delay * 2, MAX_RETRY_MS);
    }
  }
}

/**
 * The steps of one turn, posted in order and in batches as they arrive. A batch the server could
 * not take is posted again, and those after it wait, so the transcript keeps every step in order.
 */
export class EventSender {
  private buffer: TranscriptEntry[] = [];
  private chain: Promise<void> = Promise.resolve();
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly send: (entries: TranscriptEntry[]) => Promise<void>,
    private readonly log: RunnerLog,
    private readonly persistence: Persistence,
  ) {}

  push(event: AgentEvent): void {
    this.buffer.push({ ts: new Date().toISOString(), event });
    this.timer ??= setTimeout(() => this.post(), EVENT_BATCH_MS);
  }

  async flush(): Promise<void> {
    this.post();
    await this.chain;
  }

  private post(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const batch = this.buffer;
    this.buffer = [];
    if (batch.length === 0) {
      return;
    }
    this.chain = this.chain.then(() => this.deliver(batch));
  }

  private async deliver(batch: TranscriptEntry[]): Promise<void> {
    const sent = await persist(
      () => this.send(batch),
      this.persistence,
      (error) => this.log.warn({ error: describeError(error) }, "could not post a turn's steps"),
    );
    if (sent === null) {
      this.log.error({ steps: batch.length }, "gave up posting a turn's steps");
    }
  }
}

/**
 * A runner: it registers with the board server, holds the server's event stream, and runs what
 * arrives on it. Each turn pulls the board's projection and the agent's home before it starts,
 * pushes the home back after it ends, and only then reports the outcome. A broken stream is
 * reconnected; the turns in flight carry on, since everything they send travels as posts.
 */
export class RunnerDaemon {
  private readonly client: RunnerClient;
  private readonly executor: TurnExecutor;
  private readonly layout: RunnerLayout;
  private readonly version: string;
  private readonly slots: number | null;
  private readonly capabilities: readonly string[];
  private readonly log: RunnerLog;
  private readonly retryMs: number;
  private readonly postForMs: number;
  private readonly identity: GitIdentityCheck;
  private readonly cliSetup: CliSetupCheck | undefined;
  private readonly gapWatch: CliGapWatch | undefined;
  private readonly running = new Map<string, Promise<void>>();
  /** The jobs running, whose workspaces a sweep leaves to the end of their turn. */
  private readonly jobs = new Map<string, TurnJob>();
  /** Each turn in flight's handle, for the steers and stops the server sends it. */
  private readonly controls = new Map<string, TurnControl>();
  /**
   * Each conversation's latest turn here, by session key, and when its workspace is free: once its
   * CLI has ended and its work been handed back.
   */
  private readonly conversations = new Map<string, { turnId: string; free: Promise<void> }>();
  private readonly homes: HomeSync;
  private readonly board: TreeCopy;
  private abort: AbortController | null = null;
  /** Aborted by `stop`, which ends the wait between connections at once. */
  private readonly stopping = new AbortController();
  private stopped = false;
  /** The stop under way, which a second `stop` waits for. */
  private halting: Promise<void> | null = null;
  private readonly removal = Promise.withResolvers<void>();
  private loop: Promise<void> | null = null;
  private assigned: Name | null = null;
  /** Warm-session reports in order; an outcome waits for them, so the next job sees the session warm. */
  private warmChain: Promise<void> = Promise.resolve();
  /** The board sync a connection started, until it ends. */
  private syncing: Promise<void> | null = null;
  /** Whether a connection opened while a sync ran, which syncs again once that one ends. */
  private syncAgain = false;
  /** The gap watch of each connection in turn; one waits for a check the one before left running. */
  private watching: Promise<void> = Promise.resolve();

  constructor(options: RunnerDaemonOptions) {
    this.client = options.client;
    this.executor = options.executor;
    this.layout = options.layout;
    this.version = options.version;
    this.slots = options.slots;
    this.capabilities = options.capabilities ?? [];
    this.log = options.log ?? SILENT;
    this.retryMs = options.retryMs ?? 1_000;
    this.postForMs = options.postForMs ?? POST_FOR_MS;
    this.identity = options.gitIdentity ?? new GitIdentityCheck(this.log);
    this.cliSetup = options.cliSetup;
    this.gapWatch =
      options.cliSetup === undefined
        ? undefined
        : new CliGapWatch(
            options.cliSetup,
            (gaps, signal) => this.reportGaps(gaps, signal),
            options.cliRecheckMs ?? CLI_RECHECK_MS,
          );
    this.board = new TreeCopy(options.layout.board, options.layout.syncState("board"));
    this.homes = new HomeSync(options.layout, options.client.homeRemote(), this.log);
  }

  /** The name the server knows this runner by, once it has welcomed it. */
  get name(): Name {
    if (this.assigned === null) {
      throw new Error("the runner has not registered yet");
    }
    return this.assigned;
  }

  /** Where this runner keeps the board mirror, homes, repositories, and worktrees. */
  get paths(): RunnerLayout {
    return this.layout;
  }

  /** Turns in flight, by turn id. */
  get turns(): string[] {
    return [...this.running.keys()];
  }

  /**
   * Connects, and keeps connecting after the stream ends. Resolves once the first stream is open,
   * or once a stop before then has ended the loop, and rejects with the server's 401 if it refuses
   * the token before then.
   */
  async start(): Promise<void> {
    const { promise: first, resolve: opened, reject: refused } = Promise.withResolvers<void>();
    this.loop = this.connectLoop(opened, refused).finally(() => opened());
    await first;
  }

  /**
   * Resolves once the server has said the user removed this runner and the runner has stopped as
   * `stop` stops it, after which the server refuses its token; never otherwise.
   */
  get removed(): Promise<void> {
    return this.removal.promise;
  }

  /**
   * Stops taking work, waits for the turns in flight to report, and lets warm sessions go. The
   * stream closes first, so no job arrives while the runner drains; everything else travels as
   * posts, which still reach the server. A second call, as a signal during a removal's stop, waits
   * for the first.
   */
  stop(): Promise<void> {
    this.halting ??= this.halt();
    return this.halting;
  }

  private async halt(): Promise<void> {
    this.stopped = true;
    this.abort?.abort();
    this.stopping.abort();
    await this.syncing;
    await Promise.allSettled(this.running.values());
    await this.executor.close();
    await this.warmChain;
    await this.loop?.catch(() => undefined);
    await this.watching;
  }

  /** Tells the server which conversations are warm now. */
  reportWarm(keys: readonly string[]): void {
    if (this.assigned === null) {
      return;
    }
    const report = [...keys];
    this.warmChain = this.warmChain.then(() =>
      this.client.warm(report).catch((error: unknown) => {
        this.log.warn({ error: describeError(error) }, "could not report warm sessions");
      }),
    );
  }

  /** Tells the server what the CLIs lack now, trying again as a turn's posts do while connected. */
  private async reportGaps(gaps: CliGaps, signal: AbortSignal): Promise<void> {
    await persist(
      () => this.client.cliGaps(gaps, signal),
      { retryMs: this.retryMs, forMs: this.postForMs, signal },
      (error) =>
        this.log.warn({ error: describeError(error) }, "could not report what the CLIs lack"),
    );
  }

  private async connectLoop(
    opened: () => void,
    refused: (error: RunnerHttpError) => void,
  ): Promise<void> {
    let delay = this.retryMs;
    let everOpened = false;
    // Whether a stream has opened and ended since the CLIs were last checked. A CLI's check starts
    // its program (agy's opens a session, which leaves a conversation file behind), so a hello sends
    // the last answer until a connection has dropped: a retry of a hello that never got through asks
    // nothing again.
    let recheck = false;
    while (!this.stopped) {
      let streamOpened = false;
      const connection = new AbortController();
      try {
        const { all, resident, steerable, stoppable } = this.executor.clis;
        const [gitIdentityMissing, cliGaps] = await Promise.all([
          this.identity.check(),
          this.cliSetup === undefined
            ? undefined
            : this.cliSetup.last !== undefined && !recheck
              ? this.cliSetup.last
              : this.cliSetup.check(),
        ]);
        recheck = false;
        const hello: RunnerHelloInput = {
          protocol: RUNNER_PROTOCOL,
          version: this.version,
          os: runnerOs(),
          clis: all,
          residentClis: resident,
          steerableClis: steerable,
          stoppableClis: stoppable,
          branchReads: true,
          branchChanges: true,
          quotaReads: true,
          imageReads: true,
          imageWrites: true,
          projectMoves: true,
          boardSync: true,
          capabilities: [...this.capabilities],
          ...(gitIdentityMissing === null ? {} : { gitIdentityMissing }),
          ...(cliGaps === undefined ? {} : { cliGaps }),
          slots: this.slots,
          turns: this.turns,
        };
        // A stop gives up the hello and the warm report rather than wait for the server's answer,
        // and once stopped the runner opens no stream: `halt` aborts only the stream before this.
        const welcome = await this.client.hello(hello, this.stopping.signal);
        this.assigned = welcome.name;
        await this.client.warm(this.executor.warmKeys, this.stopping.signal);
        if (this.stopped) {
          break;
        }
        this.abort = new AbortController();
        this.log.info({ runner: welcome.name, server: welcome.version }, "runner connected");
        await this.client.stream(this.abort.signal, {
          onOpen: () => {
            delay = this.retryMs;
            everOpened = true;
            streamOpened = true;
            opened();
            void this.reportHeld();
            const watch = this.gapWatch;
            if (welcome.cliGapReports && watch !== undefined) {
              this.watching = this.watching.then(() => watch.run(cliGaps ?? {}, connection.signal));
            }
            // The server holds the runner's turns from its hello until it reports the copy synced.
            if (welcome.boardSync) {
              this.syncBoard();
            }
          },
          onMessage: (message) => this.handle(message),
          onMalformed: (problem) =>
            this.log.warn({ problem }, "skipped a message the runner does not understand"),
        });
      } catch (error) {
        // A token refused before the first connection will not be accepted by waiting; one refused
        // later may be a server restored from an older copy, so the runner keeps trying.
        if (!everOpened && error instanceof RunnerHttpError && error.status === 401) {
          this.stopped = true;
          refused(error);
          return;
        }
        if (!this.stopped) {
          this.log.warn({ error: describeError(error) }, "runner connection failed");
        }
      } finally {
        connection.abort();
      }
      if (streamOpened) {
        recheck = true;
      }
      if (this.stopped) {
        break;
      }
      await sleep(delay, this.stopping.signal);
      delay = Math.min(delay * 2, MAX_RETRY_MS);
    }
  }

  private handle(message: RunnerMessage): void {
    if (message.type === "turn") {
      const { job } = message;
      if (this.stopped || this.running.has(job.turnId)) {
        return;
      }
      // The server sends a conversation's next turn only once it has ended the last, so a turn of
      // the conversation still here is one the board no longer holds, whatever ended it: it stops,
      // and this one starts in the workspace only once that turn's CLI has ended.
      const key = sessionKey(job.agent, job.scope, conversationPart(job));
      const earlier = this.conversations.get(key);
      if (earlier !== undefined) {
        this.controls.get(earlier.turnId)?.stop();
        this.log.warn(
          { agent: job.agent, scope: job.scope, turnId: earlier.turnId, next: job.turnId },
          "stopping a turn the board has ended, for its conversation's next",
        );
      }
      const { promise: free, resolve: freed } = Promise.withResolvers<void>();
      this.conversations.set(key, { turnId: job.turnId, free });
      const control = new TurnControl();
      this.controls.set(job.turnId, control);
      this.jobs.set(job.turnId, job);
      const run = this.runJob(job, control, earlier?.free, () => {
        freed();
        if (this.conversations.get(key)?.turnId === job.turnId) {
          this.conversations.delete(key);
        }
      }).finally(() => {
        this.running.delete(job.turnId);
        this.controls.delete(job.turnId);
        this.jobs.delete(job.turnId);
      });
      this.running.set(job.turnId, run);
      void this.acknowledge(job.turnId);
      return;
    }
    if (message.type === "removed") {
      // The server refuses the token from here on, so asking again would only be refused; a 401
      // with no word before it is still tried again, as from a server restored from an older copy.
      if (!this.stopped) {
        this.log.warn({ runner: this.assigned }, "the board removed this runner; stopping");
        void this.stop().then(() => this.removal.resolve());
      }
      return;
    }
    const answer = (work: Promise<unknown>): void => {
      work
        .then(
          (value) => this.client.answer(message.request, { ok: true, value }),
          (error: unknown) =>
            this.client.answer(message.request, { ok: false, error: describeError(error) }),
        )
        .catch((error: unknown) => {
          this.log.warn({ error: describeError(error) }, "could not answer a request");
        });
    };
    switch (message.type) {
      case "land":
        answer(this.executor.land(message.land));
        return;
      case "close":
        answer(this.executor.closePullRequest(message.close));
        return;
      case "models":
        answer(this.executor.models(message.cli));
        return;
      case "quota":
        answer(this.quota(message.cli));
        return;
      case "file":
        answer(this.executor.readBranch(message.read));
        return;
      case "changes":
        answer(this.executor.branchChanges(message.read));
        return;
      case "diff":
        answer(this.executor.branchDiff(message.read));
        return;
      case "image":
        answer(this.executor.readImage(message.read));
        return;
      case "image_write":
        answer(this.executor.writeImage(message.write));
        return;
      case "export":
        answer(this.executor.exportProject(message.export, this.client.moveRemote()));
        return;
      case "import":
        answer(this.executor.importProject(message.import, this.client.moveRemote()));
        return;
      case "release":
        answer(this.executor.releaseProject(message.release.slug));
        return;
      case "steer": {
        const control = this.controls.get(message.turnId);
        answer(control === undefined ? Promise.resolve(false) : control.steer(message.steer));
        return;
      }
      case "stop": {
        const control = this.controls.get(message.turnId);
        control?.stop();
        answer(Promise.resolve(control !== undefined));
        return;
      }
      case "sweep":
        answer(this.executor.sweep(message.conversation, (held) => this.inUse(held)));
        return;
    }
  }

  /**
   * A CLI's plan quota, read without a turn, refused at once while the CLI is signed out: agy's read
   * would wait a minute for a sign-in code nobody can type, as long as the server waits for an
   * answer. A CLI the last check found signed out is checked again first, so one signed in since
   * is read as before, and the server hears that it is signed in.
   */
  private async quota(cli: CliKind): Promise<CliQuota | null> {
    const signedOut = (await this.cliSetup?.signedOut(cli)) ?? null;
    this.gapWatch?.changed();
    if (signedOut !== null) {
      throw new Error(signedOutQuota(signedOut));
    }
    return this.executor.quota(cli);
  }

  /**
   * Brings the board copy up to date and reports it once done, which lifts the server's hold on
   * the runner's turns. Each hello holds them again, so a connection that opens while a sync runs,
   * as one a connection before this one started, has another run once that one ends, whose end
   * the server hears after the hello; one that ended unheard would hold the runner for good.
   */
  private syncBoard(): void {
    if (this.syncing !== null) {
      this.syncAgain = true;
      return;
    }
    this.syncing = (async () => {
      do {
        this.syncAgain = false;
        try {
          await syncBoard({
            copy: this.board,
            remote: this.client.boardTree(),
            stream: this.client.boardStream(),
            report: (report) => this.client.syncReport(report),
            log: this.log,
            retryMs: this.retryMs,
            reportEndForMs: this.postForMs,
            signal: this.stopping.signal,
          });
        } catch (error) {
          this.log.error({ error: describeError(error) }, "the board sync ended");
        }
      } while (this.syncAgain && !this.stopped);
    })().finally(() => {
      this.syncing = null;
    });
  }

  /** Whether a turn running here is in that citizen's conversation, whose end removes the workspace. */
  private inUse(held: HeldWorkspace): boolean {
    return [...this.jobs.values()].some((job) => {
      const conversation = workspaceConversationOf(job);
      return (
        job.agent === held.agent &&
        conversation !== null &&
        sameConversation(conversation, held.conversation)
      );
    });
  }

  /** Reports the workspaces held here, so the server sweeps those whose conversations ended meanwhile. */
  private async reportHeld(): Promise<void> {
    try {
      await this.client.workspaces(await this.executor.held());
    } catch (error) {
      this.log.warn({ error: describeError(error) }, "could not report the workspaces held here");
    }
  }

  /**
   * Tells the server a job arrived, trying again for as long as the turn's steps would be, until
   * the turn ends. Until it hears, the server places no more turns here, and a stream that keeps
   * working never reconnects to tell it otherwise; the turn's steps and outcome count as a receipt.
   */
  private async acknowledge(turnId: string): Promise<void> {
    await persist(
      async () => {
        if (this.running.has(turnId)) {
          await this.client.received(turnId);
        }
      },
      { retryMs: this.retryMs, forMs: this.postForMs },
      (error) =>
        this.log.warn({ turnId, error: describeError(error) }, "could not acknowledge a job"),
    );
  }

  /**
   * Runs a turn once its conversation's earlier one here, if any, has left the workspace, then
   * reports it; `freed` is called once this one has left it, before its home and outcome go back.
   */
  private async runJob(
    job: TurnJob,
    control: TurnControl,
    earlier: Promise<void> | undefined,
    freed: () => void,
  ): Promise<void> {
    const sender = new EventSender((entries) => this.client.events(job.turnId, entries), this.log, {
      retryMs: this.retryMs,
      forMs: this.postForMs,
    });
    let outcome: TurnOutcome;
    // Whether the board's copy is being pulled, which no CLI waits for yet.
    let pulling = false;
    try {
      await earlier;
      pulling = true;
      await this.board.pull(this.client.boardTree());
      pulling = false;
      await this.homes.prepare(job.agent);
      outcome = await this.executor.run(job, (event) => sender.push(event), control);
    } catch (error) {
      outcome = {
        exitReason: "error",
        status: null,
        error: `the runner could not run the turn: ${describeError(error)}`,
        usage: ZERO_USAGE,
        costUsd: 0,
        session: job.session,
        model: null,
        work: null,
        leftovers: false,
        // The server out of reach for now: the same wake may pass in a minute, and nothing ran.
        ...(pulling && unreachable(error) ? { transient: true } : {}),
      };
    } finally {
      freed();
    }
    // A turn that reports no running usage, as one that saw no result or never reached its CLI,
    // leaves the session's as the job gave it.
    if (outcome.sessionUsage === undefined && job.usageSoFar !== undefined) {
      outcome = { ...outcome, sessionUsage: job.usageSoFar };
    }
    try {
      await this.homes.publish(job.agent, job.turnId);
    } catch (error) {
      this.log.warn(
        { agent: job.agent, error: describeError(error) },
        "could not push the agent's home",
      );
    }
    await sender.flush();
    await this.warmChain;
    const ack = await this.report(job.turnId, outcome);
    if (ack?.dropWorkspace === true) {
      await this.executor.dropWorkspace(job);
    }
  }

  /** Posts a turn's outcome, trying again while the server is out of reach, as across its restart. */
  private async report(turnId: string, outcome: TurnOutcome): Promise<TurnAck | null> {
    return persist(
      () => this.client.outcome(turnId, outcome),
      { retryMs: this.retryMs, forMs: this.postForMs },
      (error) =>
        this.log.warn({ turnId, error: describeError(error) }, "could not report a turn's outcome"),
    );
  }
}

export interface CreateRunnerOptions {
  readonly serverUrl: string;
  readonly token: string;
  /** The runner's own data directory. */
  readonly dataDir: string;
  readonly backends: Partial<Record<CliKind, AgentBackend>>;
  readonly version: string;
  readonly slots: number | null;
  readonly capabilities?: readonly string[] | undefined;
  readonly log?: RunnerLog | undefined;
  readonly git?: GitOps | undefined;
  readonly retryMs?: number | undefined;
  /** How long a turn's steps and outcome are posted again while the server is out of reach. */
  readonly postForMs?: number | undefined;
  readonly fetch?: typeof fetch | undefined;
  /** How long the event stream may stay silent before the runner connects again. */
  readonly streamIdleMs?: number | undefined;
  /** GitHub, for landing `ghpr` tasks; the `gh` CLI unless set. */
  readonly pullRequests?: PullRequestOps | undefined;
  /** How often a project's remote is fetched at most; a minute unless set. */
  readonly fetchIntervalMs?: number | undefined;
  /** The watch on the account's git identity, as checked at startup; a new one unless set. */
  readonly gitIdentity?: GitIdentityCheck | undefined;
  /** The watch on the CLIs' programs and sign-ins, as checked at startup; a new one unless set. */
  readonly cliSetup?: CliSetupCheck | undefined;
  /** How long between checks of the CLIs last found signed out, while connected; 5 minutes unless set. */
  readonly cliRecheckMs?: number | undefined;
}

/** A runner with its client, layout, and executor wired together; call `start` to connect it. */
export function createRunner(options: CreateRunnerOptions): RunnerDaemon {
  const layout = new RunnerLayout(options.dataDir);
  const client = new RunnerClient(
    options.serverUrl,
    options.token,
    options.fetch,
    options.streamIdleMs,
  );
  let daemon: RunnerDaemon | null = null;
  const executor = new TurnExecutor({
    layout,
    backends: options.backends,
    runnerName: () => daemon?.name ?? "runner",
    git: options.git,
    log: options.log,
    onWarmChanged: (keys) => daemon?.reportWarm(keys),
    serverUrl: options.serverUrl,
    fetchIntervalMs: options.fetchIntervalMs,
    pullRequests: options.pullRequests,
  });
  daemon = new RunnerDaemon({
    client,
    executor,
    layout,
    version: options.version,
    slots: options.slots,
    capabilities: options.capabilities,
    log: options.log,
    retryMs: options.retryMs,
    postForMs: options.postForMs,
    gitIdentity: options.gitIdentity,
    cliSetup: options.cliSetup ?? new CliSetupCheck(options.log ?? SILENT, options.backends),
    cliRecheckMs: options.cliRecheckMs,
  });
  return daemon;
}
