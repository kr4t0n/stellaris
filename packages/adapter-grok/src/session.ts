import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, mkdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  parseTurnStatus,
  ResumeError,
  TransientError,
  ZERO_USAGE,
  type AgentSpec,
  type ResidentSession,
  type ResidentStart,
  type SessionId,
  type TurnControl,
  type TurnResult,
} from "@stellaris/runner-core";
import {
  addUsage,
  CliQuotaSchema,
  grokPool,
  type AgentEvent,
  type CliQuota,
  type GrokPool,
  type ResumeFailure,
  type TurnExitReason,
  type TurnStatus,
  type Usage,
} from "@stellaris/shared";
import type { SDKMessage } from "@cursor/sdk";
import { checkBoard } from "./board.js";
import { jsonObject } from "./json.js";
import { brokeSchema, kindOf, refusesSession, wordsOf } from "./failures.js";
import {
  DEFAULT_MODEL,
  INCLUDED_NAMES,
  modelChoice,
  offersSubagent,
  takesOutputSchema,
  type AccountModels,
} from "./models.js";
import type { ModelChoice, PromptEnd } from "./protocol.js";
import { SdkProcess, SdkRefusal, within, type SdkProcessOptions } from "./sdk-process.js";
import { callStep, resultStep, subagentModelOf } from "./steps.js";
import {
  holds,
  NOTHING_USED,
  totalOf,
  turnUsage,
  usageOf,
  type SessionTotal,
  type TurnUse,
} from "./usage.js";

export interface GrokSessionOptions extends SdkProcessOptions {
  /** Where the adapter keeps each session: the SDK's own store of it, and its rules files. */
  readonly stateDir: string;
  /** How long each try of the board's check before a turn may take; tests shorten it. */
  readonly boardCheckMs?: number | undefined;
  /** How long the SDK may take to open a session; tests shorten it. */
  readonly openLimitMs?: number | undefined;
  /** How long a turn asked to stop may take to say so before its process is killed. */
  readonly stopGraceMs?: number | undefined;
  /** How long to wait before each further read of a usage record that lags; tests shorten it. */
  readonly recordWaitsMs?: readonly number[] | undefined;
  /** Directory to write what the SDK reported to, one file per turn, for fixtures. */
  readonly recordDir?: string | undefined;
  /** The clock a limit is stamped by; tests inject one. */
  readonly now?: (() => Date) | undefined;
}

/** Above the 18 s the SDK goes on trying a service that is away. A turn's own limit starts later. */
const OPEN_LIMIT_MS = 60_000;

const STOP_GRACE_MS = 15_000;

/** The record holds a turn within moments of its end, or the next turn counts what it missed. */
const RECORD_WAITS_MS = [500, 1_500, 3_000];

/** How long one read of the record may take, which the SDK otherwise goes on trying. */
const RECORD_LIMIT_MS = 10_000;

/** The SDK cuts a rules file at 100 KiB, telling the model but not its caller. */
export const RULES_LIMIT_BYTES = 102_400;

/** A session id as the adapter makes them, which names a folder. */
const SESSION_ID = /^agent-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export function newSessionId(): SessionId {
  return `agent-${randomUUID()}`;
}

/** What a session's rules files hold: the instructions, and which models its sub-agents may run. */
function rulesOf(instructions: string): string {
  return [
    instructions.trimEnd(),
    "",
    "## Sub-agents",
    "",
    `Start a sub-agent only on the model you run on or on one of ${INCLUDED_NAMES}, by the names its tool lists them under, such as cursor-grok-4.5-high. A turn that starts one on any other model is stopped.`,
    "",
  ].join("\n");
}

/** What the board calls the models of each pool, where it says that their limit holds turns. */
const POOL_LABELS: Readonly<Record<GrokPool, string>> = {
  grok: "Grok and Composer models",
  "3p": "third-party models",
  auto: "Auto models",
};

/** How a rules file that goes on from the one before begins. */
const CONTINUED = "# Your instructions, continued\n\n";

/** The rules in as many files as the SDK reads whole, cut between lines where one is in reach. */
export function splitRules(rules: string): string[] {
  const files: string[] = [];
  let head = "";
  let rest = Buffer.from(rules, "utf8");
  while (head.length + rest.length > RULES_LIMIT_BYTES) {
    const room = RULES_LIMIT_BYTES - head.length;
    let at = rest.lastIndexOf("\n", room - 1) + 1;
    if (at === 0) {
      // A line longer than a file is cut before a character, never inside one.
      at = room;
      while (((rest[at] ?? 0) & 0xc0) === 0x80) {
        at -= 1;
      }
    }
    files.push(head + rest.subarray(0, at).toString("utf8"));
    rest = rest.subarray(at);
    head = CONTINUED;
  }
  return [...files, head + rest.toString("utf8")];
}

/** How the turn must end, for a model that takes no schema for its last message. */
function statusRequest(schema: Record<string, unknown>): string {
  return [
    "Your turn's last message is the status object alone, as JSON in a ```json fence, matching this JSON Schema:",
    "",
    "```json",
    JSON.stringify(schema),
    "```",
  ].join("\n");
}

/** What a turn whose last message held no valid status object is asked once more. */
function statusReask(schema: Record<string, unknown>): string {
  return [
    "Your last message held no valid status object. Reply with only the status object, as JSON, matching this JSON Schema:",
    "",
    "```json",
    JSON.stringify(schema),
    "```",
  ].join("\n");
}

interface TurnRun {
  readonly emit: (event: AgentEvent) => void;
  /** The text of the message being said, gathered from its chunks until a step ends it. */
  message: string;
  /** The last message said in full. */
  finalText: string;
  readonly started: Set<string>;
  readonly finished: Set<string>;
  contextTokens: number | undefined;
  /** Whether a prompt of the turn is on its way or running, so a steer has something to reach. */
  prompting: boolean;
  /** Why the turn is ending before the model ended it. */
  cut: "stopped" | "timeout" | "subagent" | undefined;
  /** Ends the board's check when the turn is cut. */
  readonly cutting: AbortController;
  /** The model that a sub-agent started on and that none may. */
  subagentModel: string | undefined;
  /** Whether the SDK refused the turn's prompt for the saved session, which it reads only then. */
  resumeRefused: boolean;
}

/**
 * A Grok Build session on Cursor's SDK, in a process of its own that starts with it and ends with
 * it: for one cold turn, or for a resident session's lifetime. The SDK keeps the session in a
 * folder of the adapter's, beside the rules files its instructions came in, which stay as they were
 * written and where they were for the session's whole life, since the model takes a file at another
 * path for new rules.
 */
export class GrokSession implements ResidentSession {
  private active: TurnRun | null = null;
  private closed = false;
  /** Whether the board answered as the session started, which the first turn needn't ask again. */
  private boardAnswered = true;
  /** Whether the next prompt is the first of a saved session, which it has yet to run on. */
  private resuming: boolean;
  /** What the session had used after its last turn, where that is known. */
  private total: SessionTotal | undefined;
  private sdk: SdkProcess | undefined;
  /** How the process ended, once it has. */
  private exit: string | undefined;
  private readonly recorded: string[] = [];
  /** The model the citizen runs. */
  private readonly model: string;
  /** Every model the account has, by which a sub-agent's is told. */
  private listed: readonly string[] = [];

  private constructor(
    private readonly options: GrokSessionOptions,
    private readonly models: AccountModels,
    private readonly spec: AgentSpec,
    private readonly start: ResidentStart,
  ) {
    this.model = spec.model ?? DEFAULT_MODEL;
    this.resuming = !start.newSession;
    this.total = start.newSession
      ? NOTHING_USED
      : start.usageSoFar === undefined || start.costSoFarUsd === undefined
        ? undefined
        : { usage: start.usageSoFar, costUsd: start.costSoFarUsd };
  }

  get session(): SessionId {
    return this.start.session;
  }

  private get folder(): string {
    return path.join(this.options.stateDir, this.start.session);
  }

  private get storeDir(): string {
    return path.join(this.folder, "store");
  }

  /**
   * Opens the session while the board is asked for its tools, so a board out of reach fails the
   * turn before any prompt. A new session that fails to start leaves nothing behind, since nothing
   * will name it again; a saved one is resumed or the turn fails, never replaced.
   */
  static async start(
    options: GrokSessionOptions,
    models: AccountModels,
    spec: AgentSpec,
    start: ResidentStart,
    control?: TurnControl,
  ): Promise<GrokSession> {
    if (!SESSION_ID.test(start.session)) {
      throw new ResumeError("lost", `${start.session} is no session of this adapter's`);
    }
    const session = new GrokSession(options, models, spec, start);
    const stop = new AbortController();
    const detach = control?.attach({
      stop: () => {
        stop.abort();
        session.sdk?.kill();
      },
    });
    try {
      const board = session.checkBoard(stop.signal);
      // An open that fails first leaves the check to end by itself.
      board.catch(() => undefined);
      await session.open(stop.signal);
      await board;
      stop.signal.throwIfAborted();
      return session;
    } catch (error) {
      stop.abort();
      await session.close();
      if (start.newSession) {
        await rm(session.folder, { recursive: true, force: true });
      }
      throw control?.stopped === true
        ? new Error("the turn was stopped before the session opened")
        : error;
    } finally {
      detach?.();
    }
  }

  private checkBoard(signal?: AbortSignal): Promise<void> {
    return checkBoard({
      ...this.start.mcp,
      limitMs: this.options.boardCheckMs,
      ...(signal === undefined ? {} : { signal }),
    });
  }

  private async open(signal: AbortSignal): Promise<void> {
    const { start, spec } = this;
    if (!start.newSession && !(await isFolder(this.storeDir))) {
      throw new ResumeError("lost", `nothing is kept of session ${start.session}`);
    }
    const rulesDirs = await this.rulesFolders();
    const sdk = await SdkProcess.start(this.options, spec.cwd, {
      message: (message) => {
        this.record("msg", message);
        this.onMessage(message);
      },
      modelCall: (inputTokens) => {
        this.record("delta", { type: "model-call-completed", usage: { inputTokens } });
        if (this.active !== null) {
          this.active.contextTokens = inputTokens;
        }
      },
      exit: (words) => {
        this.exit = words;
      },
    });
    this.sdk = sdk;
    signal.throwIfAborted();
    const opening = async (): Promise<true> => {
      const model = await this.chooseModel(sdk);
      try {
        await sdk.open({
          session: start.session,
          newSession: start.newSession,
          model,
          cwd: spec.cwd,
          rulesDirs,
          storeDir: this.storeDir,
          mcp: start.mcp,
        });
      } catch (error) {
        throw openFailure(error, start.newSession);
      }
      return true;
    };
    const limitMs = this.options.openLimitMs ?? OPEN_LIMIT_MS;
    if ((await within(opening(), limitMs)) === undefined) {
      throw new TransientError(`Grok Build did not open the session within ${limitMs} ms`);
    }
  }

  /**
   * The citizen's model and effort with the settings the service lists for it. A list it refuses
   * says nothing of a saved session, and no model runs without one, on the service's own defaults.
   */
  private async chooseModel(sdk: SdkProcess): Promise<ModelChoice> {
    const listed = await this.models
      .including(this.model, () => sdk.models())
      .catch((error: unknown) => {
        throw openFailure(error, true);
      });
    this.listed = listed.map(({ id }) => id);
    return modelChoice(listed, this.model, this.spec.effort);
  }

  /**
   * The folders of the session's rules files, one each, written as the session begins. A resumed
   * session's stay as they were, whatever the instructions are now, since the model keeps the ones
   * it began with and the prompt brings it any change; only with the first one gone are they
   * written again.
   */
  private async rulesFolders(): Promise<string[]> {
    const folderAt = (at: number): string =>
      path.join(this.folder, at === 0 ? "rules" : `rules-${at + 1}`);
    const fileAt = (at: number): string => path.join(folderAt(at), "AGENTS.md");
    const kept: string[] = [];
    while (existsSync(fileAt(kept.length))) {
      kept.push(folderAt(kept.length));
    }
    if (kept.length > 0) {
      return kept;
    }
    const files = splitRules(rulesOf(this.start.instructions));
    return Promise.all(
      files.map(async (file, at) => {
        await mkdir(folderAt(at), { recursive: true });
        await writeFile(fileAt(at), file);
        return folderAt(at);
      }),
    );
  }

  /** Keeps a line for the turn's recording, in the form the tests replay. */
  private record(k: string, v?: unknown): void {
    if (this.options.recordDir !== undefined) {
      this.recorded.push(`${JSON.stringify({ k, v })}\n`);
    }
  }

  private async flushRecording(): Promise<void> {
    const { recordDir } = this.options;
    if (recordDir === undefined || this.recorded.length === 0) {
      return;
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const file = path.join(recordDir, `grok-${this.spec.agent}-${stamp}.jsonl`);
    await mkdir(recordDir, { recursive: true });
    await appendFile(file, this.recorded.splice(0).join(""), "utf8");
  }

  private onMessage(message: SDKMessage): void {
    const turn = this.active;
    if (turn === null) {
      return;
    }
    if (message.type === "assistant") {
      for (const block of message.message.content) {
        turn.message += block.type === "text" ? block.text : "";
      }
      return;
    }
    this.endMessage(turn);
    if (message.type !== "tool_call") {
      return;
    }
    if (!turn.started.has(message.call_id)) {
      turn.started.add(message.call_id);
      turn.emit(callStep(message));
      const model = subagentModelOf(message);
      if (!offersSubagent(model, this.model, this.listed)) {
        turn.subagentModel = model;
        this.cut(turn, "subagent");
      }
    }
    if (message.status !== "running" && !turn.finished.has(message.call_id)) {
      turn.finished.add(message.call_id);
      turn.emit(resultStep(message));
    }
  }

  /** Ends the message being said: one `text` step for it, its chunks joined. */
  private endMessage(turn: TurnRun): void {
    if (turn.message !== "") {
      turn.emit({ type: "text", delta: turn.message });
      turn.finalText = turn.message;
      turn.message = "";
    }
  }

  /** Ends the turn before the model does: cancels its prompt, and kills a process that won't. */
  private cut(turn: TurnRun, why: NonNullable<TurnRun["cut"]>): void {
    if (this.active !== turn || turn.cut !== undefined) {
      return;
    }
    turn.cut = why;
    turn.cutting.abort();
    if (turn.prompting) {
      void this.sdk?.cancel().catch(() => undefined);
      setTimeout(() => {
        if (turn.prompting) {
          this.sdk?.kill();
        }
      }, this.options.stopGraceMs ?? STOP_GRACE_MS).unref();
    }
  }

  /**
   * Adds to the running prompt. The model gets it once its request in flight is answered, or a
   * running command ends, which can take longer than the board waits for an answer; so it is taken
   * at once, and its step comes when the model has it. One the prompt ended without stays unread.
   */
  private steer(turn: TurnRun, id: string, text: string): boolean {
    if (this.active !== turn || turn.cut !== undefined || !turn.prompting) {
      return false;
    }
    this.process().steer(text, () => {
      if (this.active === turn) {
        this.endMessage(turn);
        turn.emit({ type: "steered", steer: id });
      }
    });
    return true;
  }

  private process(): SdkProcess {
    if (this.sdk === undefined) {
      throw new Error("the session's process never started");
    }
    return this.sdk;
  }

  private async prompt(turn: TurnRun, text: string): Promise<PromptEnd> {
    const { resuming } = this;
    this.resuming = false;
    turn.prompting = true;
    this.record("run");
    try {
      const end = await this.process().prompt({
        text,
        ...(takesOutputSchema(this.model)
          ? { outputSchema: jsonObject(this.start.statusSchema) }
          : {}),
      });
      this.record("result", end);
      return end;
    } catch (error) {
      if (error instanceof SdkRefusal) {
        turn.resumeRefused = resuming && refusesSession(error.failure);
        return { status: "error", error: error.failure };
      }
      const message = this.exit ?? (error instanceof Error ? error.message : String(error));
      return { status: "error", error: { message } };
    } finally {
      turn.prompting = false;
      this.endMessage(turn);
    }
  }

  async runTurn(
    prompt: string,
    onEvent?: (event: AgentEvent) => void,
    control?: TurnControl,
  ): Promise<TurnResult> {
    if (this.closed) {
      throw new Error("the resident session has ended");
    }
    if (this.active !== null) {
      throw new Error("a turn is already running on this resident session");
    }
    const events: AgentEvent[] = [];
    const emit = (event: AgentEvent): void => {
      events.push(event);
      onEvent?.(event);
    };
    const turn: TurnRun = {
      emit,
      message: "",
      finalText: "",
      started: new Set(),
      finished: new Set(),
      contextTokens: undefined,
      prompting: false,
      cut: undefined,
      cutting: new AbortController(),
      subagentModel: undefined,
      resumeRefused: false,
    };
    this.active = turn;
    const limit = this.start.limits.timeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let detach: (() => void) | undefined;
    try {
      if (limit !== null) {
        timer = setTimeout(() => this.cut(turn, "timeout"), limit);
      }
      detach = control?.attach({
        steer: (steer) => Promise.resolve(this.steer(turn, steer.id, steer.text)),
        stop: () => this.cut(turn, "stopped"),
      });
      if (!this.boardAnswered) {
        await this.checkBoard(turn.cutting.signal).catch((error: unknown) => {
          if (turn.cut === undefined) {
            throw error;
          }
        });
      }
      this.boardAnswered = false;
      emit({
        type: "turn_started",
        agent: this.spec.agent,
        session: this.session,
        runner: this.spec.runner,
        model: this.model,
      });
      // A resumed session the board holds no total for starts from the record, or uncounted.
      const before = this.total ?? (await this.readTotal(NOTHING_USED));
      const { end, ran, status } = await this.converse(turn, prompt);
      // The turn has its end, which a stop or the time limit that comes now changes no more.
      detach?.();
      clearTimeout(timer);
      await this.flushRecording();
      const used: TurnUse =
        before === undefined
          ? { usage: ran, costUsd: 0 }
          : turnUsage(await this.settledTotal(before, ran), before, ran);
      this.total = used.total;
      return this.resultOf(turn, end, status, used, events);
    } finally {
      detach?.();
      clearTimeout(timer);
      this.active = null;
    }
  }

  /** The turn's prompt, and the one more a turn that ended without its status object is asked. */
  private async converse(
    turn: TurnRun,
    prompt: string,
  ): Promise<{ end: PromptEnd | undefined; ran: Usage; status: TurnStatus | null }> {
    const { statusSchema } = this.start;
    let end: PromptEnd | undefined;
    let ran = ZERO_USAGE;
    let status: TurnStatus | null = null;
    const ask = async (text: string): Promise<void> => {
      end = await this.prompt(turn, text);
      ran = addUsage(ran, end.usage === undefined ? ZERO_USAGE : usageOf(end.usage));
      turn.finalText = end.result ?? turn.finalText;
      status = parseTurnStatus(end.structured, turn.finalText);
    };
    // A stop handed over as the turn attached has ended it already, so the model gets no request.
    if (turn.cut === undefined) {
      await ask(
        takesOutputSchema(this.model) ? prompt : `${prompt}\n\n${statusRequest(statusSchema)}`,
      );
    }
    if (status === null && turn.cut === undefined && ended(end)) {
      await ask(statusReask(statusSchema));
    }
    return { end, ran, status };
  }

  /** The session's total by the service's record, or undefined where that can't be read. */
  private async readTotal(before: SessionTotal): Promise<SessionTotal | undefined> {
    try {
      const record = await within(this.process().usage(), RECORD_LIMIT_MS);
      return record === undefined ? undefined : totalOf(record, before);
    } catch {
      return undefined;
    }
  }

  /** The record once it holds the turn that just ended, or as it stands when it still lags. */
  private async settledTotal(before: SessionTotal, ran: Usage): Promise<SessionTotal | undefined> {
    let total = await this.readTotal(before);
    for (const wait of this.options.recordWaitsMs ?? RECORD_WAITS_MS) {
      if (total === undefined || holds(total, before, ran)) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, wait));
      total = await this.readTotal(before);
    }
    return total;
  }

  private resultOf(
    turn: TurnRun,
    end: PromptEnd | undefined,
    status: TurnStatus | null,
    used: TurnUse,
    events: AgentEvent[],
  ): TurnResult {
    let exitReason: TurnExitReason;
    let error: string | undefined;
    let transient = false;
    let resumeFailed: ResumeFailure | undefined;
    let quota: CliQuota | undefined;
    if (turn.cut === "stopped") {
      exitReason = "stopped";
    } else if (turn.cut === "timeout") {
      exitReason = "timeout";
      error = `turn exceeded ${this.start.limits.timeoutMs} ms`;
    } else if (turn.cut === "subagent") {
      exitReason = "error";
      error = `the turn was stopped since it started a sub-agent on ${turn.subagentModel}: sub-agents run only on the turn's own model or on one of ${INCLUDED_NAMES}`;
    } else if (ended(end)) {
      exitReason = "completed";
      error = status === null ? "the turn ended without a parsable status object" : undefined;
    } else if (end?.status === "cancelled") {
      exitReason = "interrupted";
      error = "turn interrupted";
    } else {
      exitReason = "error";
      const failure = end?.error ?? { message: "the SDK ended the turn with no reason" };
      const kind = kindOf(failure);
      error = wordsOf(failure, kind);
      transient = kind === "transient";
      resumeFailed = turn.resumeRefused ? "retry" : undefined;
      if (kind === "limit") {
        // The SDK names neither what is used up nor a reset, so the board holds the models that draw
        // on what this one does for half an hour, and lets one turn try.
        const observedAt = (this.options.now?.() ?? new Date()).toISOString();
        const key = grokPool(this.model);
        quota = CliQuotaSchema.parse({
          observedAt,
          source: "turn",
          status: "warning",
          pools: [{ key, label: POOL_LABELS[key], limited: true, limitedUntil: null, observedAt }],
        });
      }
    }
    if (error !== undefined) {
      turn.emit({ type: "error", message: error });
    }
    const { usage, costUsd, total } = used;
    turn.emit({ type: "turn_completed", usage, costUsd, status, exitReason });
    return {
      events,
      finalText: turn.finalText,
      usage,
      costUsd,
      status,
      exitReason,
      ...(error === undefined ? {} : { error }),
      session: this.session,
      model: this.model,
      ...(total === undefined ? {} : { sessionCostUsd: total.costUsd, sessionUsage: total.usage }),
      ...(turn.contextTokens === undefined ? {} : { contextTokens: turn.contextTokens }),
      ...(quota === undefined ? {} : { quota }),
      ...(transient ? { transient: true } : {}),
      ...(resumeFailed === undefined ? {} : { resumeFailed }),
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.sdk?.close();
  }
}

/** Whether the model ended the prompt itself, its last message matching the schema or not. */
function ended(end: PromptEnd | undefined): boolean {
  return end?.status === "finished" || (end?.status === "error" && brokeSchema(end.error));
}

/**
 * Why a session did not open. A saved one the SDK doesn't know is lost; one it refused for another
 * reason of its own is tried again. Any other failure says nothing of the session, which stays.
 */
function openFailure(error: unknown, newSession: boolean): unknown {
  if (!(error instanceof SdkRefusal)) {
    return error;
  }
  const { failure } = error;
  if (!newSession && failure.code === "agent_not_found") {
    return new ResumeError("lost", failure.message);
  }
  if (!newSession && refusesSession(failure)) {
    return new ResumeError("retry", failure.message);
  }
  const kind = kindOf(failure);
  return kind === "transient"
    ? new TransientError(failure.message)
    : new Error(wordsOf(failure, kind));
}

async function isFolder(folder: string): Promise<boolean> {
  try {
    return (await stat(folder)).isDirectory();
  } catch {
    return false;
  }
}
