import { randomUUID, type UUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { appendFile, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  query,
  type EffortLevel,
  type ModelInfo,
  type Options,
  type PermissionMode,
  type Query,
  type SDKMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  accountHome,
  CLI_ENV,
  parseTurnStatus,
  ResumeError,
  ZERO_USAGE,
  type AgentBackend,
  type AgentSpec,
  type ResidentSession,
  type ResidentStart,
  type SessionId,
  type TurnControl,
  type TurnRequest,
  type TurnResult,
} from "@stellaris/runner-core";
import {
  addUsage,
  AGENT_TOKEN_ENV,
  capOutput,
  mergeQuota,
  RUNNER_TOKEN_ENV,
  type AgentEvent,
  type CliQuota,
  type ModelOption,
  type ResumeFailure,
  type TurnExitReason,
  type Usage,
} from "@stellaris/shared";
import { z } from "zod";

import { limitedQuota, quotaFromRateLimit, quotaFromUsage } from "./quota.js";

export { parseTurnStatus };
export { limitedQuota, quotaFromRateLimit, quotaFromUsage };

/**
 * The SDK's usage read behind `/usage`, marked experimental and named to say so. Typed from the
 * SDK's own `Query`, so a release that renames or drops it fails the type check here.
 */
type UsageRead = Query["usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET"];

/** What a query returns: the message stream, plus the controls a resident session uses when the SDK offers them. */
export type QueryStream = AsyncIterable<SDKMessage> & {
  interrupt?: () => Promise<unknown>;
  close?: () => void;
  supportedModels?: () => Promise<ModelInfo[]>;
  applyFlagSettings?: Query["applyFlagSettings"];
  /** The CLI's settings in force. The SDK's query has it at runtime, but its types leave it out. */
  getSettings?: () => Promise<unknown>;
  usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET?: UsageRead;
};

/** Streaming input that never sends a message, for a query opened only to ask the CLI something. */
function silentInput(): AsyncIterable<SDKUserMessage> {
  return {
    [Symbol.asyncIterator]: () => ({
      next: () => new Promise<IteratorResult<SDKUserMessage>>(() => undefined),
    }),
  };
}

/** The SDK's words for each effort level, from its `EffortLevel` documentation. */
const EFFORT_LEVELS: Readonly<Record<EffortLevel, string>> = {
  low: "Minimal thinking, fastest responses",
  medium: "Moderate thinking",
  high: "Deep reasoning",
  xhigh: "Deeper than high",
  max: "Maximum effort",
};

/** An effort Claude Code takes, or undefined for one it does not, which then runs the default. */
export function claudeEffort(effort: string | undefined): EffortLevel | undefined {
  return Object.keys(EFFORT_LEVELS).find((level): level is EffortLevel => level === effort);
}

/** The effort levels a model lists, none for one that says it takes no effort. */
function effortLevels(model: ModelInfo): readonly EffortLevel[] {
  return model.supportsEffort === false ? [] : (model.supportedEffortLevels ?? []);
}

/** What `getSettings` answers, of which only the model and effort of the next message are read. */
const SettingsInForceSchema = z.object({
  applied: z.object({ model: z.string(), effort: z.string().nullish() }),
});

/**
 * The effort each listed model runs when none is set, by the model's id, as the CLI itself works it
 * out: each model is set in turn on `listing`, a query that takes no turn, and the CLI asked what
 * its next message would send. `applyFlagSettings` moves that query alone and, unlike `setModel`,
 * never makes a model call to check an id. The CLI passes over an id it may not run with no error,
 * still on the model before, so an answer counts only for the model it names. A model with no answer
 * that counts is left out.
 */
async function unsetEfforts(
  listing: QueryStream,
  models: readonly ModelInfo[],
): Promise<Map<string, EffortLevel>> {
  const unset = new Map<string, EffortLevel>();
  for (const model of models) {
    const levels = effortLevels(model);
    if (levels.length === 0) {
      continue;
    }
    try {
      await listing.applyFlagSettings?.({ model: model.value });
      const { applied } = SettingsInForceSchema.parse(await listing.getSettings?.());
      const level = levels.find((each) => each === applied.effort);
      if (level !== undefined && applied.model === (model.resolvedModel ?? model.value)) {
        unset.set(model.value, level);
      }
    } catch {
      // The list is worth having without this model's default.
    }
  }
  return unset;
}

/**
 * The SDK's model list as choices. Its `default` entry is the CLI's own default rather than a model
 * to pin, so it only marks the first model it resolves to. A model's effort levels are those it
 * lists, and its default the one `unset` holds for it, since the SDK's list doesn't say.
 */
export function modelOptions(
  models: readonly ModelInfo[],
  unset: ReadonlyMap<string, EffortLevel> = new Map(),
): ModelOption[] {
  const fallback = models.find((model) => model.value === "default");
  const target = fallback === undefined ? undefined : (fallback.resolvedModel ?? fallback.value);
  let marked = false;
  return models
    .filter((model) => model.value !== "default")
    .map((model) => {
      const isDefault = !marked && (model.resolvedModel ?? model.value) === target;
      marked ||= isDefault;
      const defaultEffort = unset.get(model.value);
      return {
        id: model.value,
        name: model.displayName,
        description: model.description,
        isDefault,
        efforts: effortLevels(model).map((level) => ({
          id: level,
          description: EFFORT_LEVELS[level],
        })),
        ...(defaultEffort === undefined ? {} : { defaultEffort }),
      };
    });
}

/** The SDK entry point, injectable so tests can replay recorded message streams. */
export type QueryFn = (params: {
  prompt: string | AsyncIterable<SDKUserMessage>;
  options?: Options;
}) => QueryStream;

export interface ClaudeBackendOptions {
  readonly model?: string | undefined;
  readonly effort?: Options["effort"] | undefined;
  /** Defaults to `bypassPermissions`; another mode with `allowedTools` restricts this runner's agents. */
  readonly permissionMode?: PermissionMode | undefined;
  /** Permission rules auto-allowed without a prompt. Only meaningful with a mode that asks. */
  readonly allowedTools?: readonly string[] | undefined;
  readonly disallowedTools?: readonly string[] | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly stderr?: ((line: string) => void) | undefined;
  readonly pathToClaudeCodeExecutable?: string | undefined;
  /** Directory to append raw SDK message streams to, one file per turn, for fixtures. */
  readonly recordDir?: string | undefined;
  readonly queryFn?: QueryFn | undefined;
  /** The clock quota reports are stamped by; tests inject one. */
  readonly now?: (() => Date) | undefined;
}

interface Block {
  type?: unknown;
  text?: unknown;
  id?: unknown;
  name?: unknown;
  input?: unknown;
  tool_use_id?: unknown;
  is_error?: unknown;
  content?: unknown;
}

interface TurnState {
  /** The sum of the turn's results, each its own run's main loop alone. */
  usage: Usage;
  /**
   * The session's running usage, summed over its models, as the latest result that reported it
   * said: every request of the query and of the session before it, sub-agents' and the CLI's own.
   */
  sessionUsage: Usage | undefined;
  /**
   * The most the session can have held before the turn's first result that reported its running
   * usage: that usage less the run's own, since the run spent its main loop at least.
   */
  heldBefore: Usage | undefined;
  /**
   * The whole input of the turn's latest call in the session's own thread: how large the session
   * had grown, which a sub-agent's calls do not say.
   */
  contextTokens: number | undefined;
  /** Cumulative for the query: per turn on a cold run, running total on a resident session. */
  totalCostUsd: number;
  finalText: string;
  structured: unknown;
  exitReason: TurnExitReason;
  error: string | undefined;
  sawResult: boolean;
  /** The model the CLI announced on its first init message. */
  model: string | undefined;
  /** Whether the turn has seen its init message; the SDK can send more than one per query. */
  initialized: boolean;
  /** The plan quota the turn's rate-limit events reported, merged in order. */
  quota: CliQuota | undefined;
  /** What the CLI said when the API refused the turn for the plan's limit. */
  limitText: string | undefined;
  /** Whether the latest result ended its run on an API error: a success marked `is_error`. */
  apiError: boolean;
  /**
   * Whether the CLI's own message about an API error said the service was overloaded or failing, or
   * the connection to it failed.
   */
  serverError: boolean;
  /** Whether that API error may pass in a minute: the service's to fix, or a request cut off. */
  transient: boolean;
}

interface HandlerContext {
  readonly agent: string;
  readonly runner: string;
  /** Cold turns announce themselves on the SDK's init message; resident turns announce per prompt. */
  readonly announceOnInit: boolean;
  readonly now: () => Date;
}

function freshState(model?: string): TurnState {
  return {
    usage: ZERO_USAGE,
    sessionUsage: undefined,
    heldBefore: undefined,
    contextTokens: undefined,
    totalCostUsd: 0,
    finalText: "",
    structured: null,
    exitReason: "error",
    error: undefined,
    sawResult: false,
    model,
    initialized: false,
    quota: undefined,
    limitText: undefined,
    apiError: false,
    serverError: false,
    transient: false,
  };
}

function isBlock(value: unknown): value is Block {
  return typeof value === "object" && value !== null;
}

function blocksOf(content: unknown): Block[] {
  return Array.isArray(content) ? content.filter(isBlock) : [];
}

/** A tool result's content as text: a string, or its text blocks, with other blocks named. */
function resultText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  return blocksOf(content)
    .map((block) =>
      block.type === "text" && typeof block.text === "string"
        ? block.text
        : `[${typeof block.type === "string" ? block.type : "content"}]`,
    )
    .join("\n");
}

function numberField(raw: unknown, key: string): number {
  if (typeof raw !== "object" || raw === null) {
    return 0;
  }
  const value: unknown = Reflect.get(raw, key);
  return typeof value === "number" ? value : 0;
}

function usageOf(raw: unknown): Usage {
  return {
    inputTokens: numberField(raw, "input_tokens"),
    outputTokens: numberField(raw, "output_tokens"),
    cacheReadTokens: numberField(raw, "cache_read_input_tokens"),
    cacheWriteTokens: numberField(raw, "cache_creation_input_tokens"),
  };
}

/**
 * The whole input of one API call: what it read outside the cache, from it, and into it. A call
 * that sampled several times sums them at the top level, and its last `message` iteration, when
 * it lists them, holds the context the call ended with, as the SDK's `BetaUsage` documents.
 */
function contextOf(raw: unknown): number {
  const iterations: unknown =
    typeof raw === "object" && raw !== null ? Reflect.get(raw, "iterations") : null;
  const last = blocksOf(iterations)
    .filter((iteration) => iteration.type === "message")
    .at(-1);
  const usage = usageOf(last ?? raw);
  return usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
}

/**
 * A result's `modelUsage` summed over its models, or undefined when it names none: a result the
 * CLI wrote before it opened the session, as for a resume it could not make, carries an empty one.
 */
function sessionUsageOf(raw: unknown): Usage | undefined {
  if (typeof raw !== "object" || raw === null) {
    return undefined;
  }
  const models: unknown[] = Object.values(raw);
  if (models.length === 0) {
    return undefined;
  }
  return models.reduce<Usage>(
    (total, model) =>
      addUsage(total, {
        inputTokens: numberField(model, "inputTokens"),
        outputTokens: numberField(model, "outputTokens"),
        cacheReadTokens: numberField(model, "cacheReadInputTokens"),
        cacheWriteTokens: numberField(model, "cacheCreationInputTokens"),
      }),
    ZERO_USAGE,
  );
}

/** What `now` grew by from `from`, never less than nothing in any count. */
function grownBy(now: Usage, from: Usage): Usage {
  return {
    inputTokens: Math.max(0, now.inputTokens - from.inputTokens),
    outputTokens: Math.max(0, now.outputTokens - from.outputTokens),
    cacheReadTokens: Math.max(0, now.cacheReadTokens - from.cacheReadTokens),
    cacheWriteTokens: Math.max(0, now.cacheWriteTokens - from.cacheWriteTokens),
  };
}

/** Whether any count of `usage` is below the same count of `floor`. */
function fallsShort(usage: Usage, floor: Usage): boolean {
  return (
    usage.inputTokens < floor.inputTokens ||
    usage.outputTokens < floor.outputTokens ||
    usage.cacheReadTokens < floor.cacheReadTokens ||
    usage.cacheWriteTokens < floor.cacheWriteTokens
  );
}

/**
 * A turn's own usage: what the session's running usage grew by from where the board left it. It
 * is the sum of the turn's results instead, which leaves out its sub-agents and the CLI's own
 * calls, when the growth cannot be measured: on a resumed session whose last turn left no running
 * usage, and on one the CLI resumed from less than the board held, as after it was killed outright
 * before it saved its totals.
 */
function turnUsage(state: TurnState, soFar: Usage | undefined): Usage {
  const now = state.sessionUsage;
  const before = state.heldBefore;
  if (
    now === undefined ||
    before === undefined ||
    soFar === undefined ||
    fallsShort(before, soFar)
  ) {
    return state.usage;
  }
  return grownBy(now, soFar);
}

/**
 * The subprocess environment: inherit, add the runner's settings for every CLI and the board
 * token, and drop nested-session markers and the runner's own token, which no turn is given.
 */
export function subprocessEnv(
  base: Readonly<Record<string, string | undefined>>,
  extra: Readonly<Record<string, string | undefined>>,
  token: string,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries({ ...base, ...extra })) {
    if (key === "CLAUDECODE" || key.startsWith("CLAUDE_CODE_") || key === RUNNER_TOKEN_ENV) {
      continue;
    }
    env[key] = value;
  }
  Object.assign(env, CLI_ENV);
  env[AGENT_TOKEN_ENV] = token;
  return env;
}

/** Maps one SDK message onto board events and the turn's state. Shared by cold and resident turns. */
function handleMessage(
  message: SDKMessage,
  context: HandlerContext,
  emit: (event: AgentEvent) => void,
  toolNames: Map<string, string>,
  state: TurnState,
): void {
  switch (message.type) {
    case "system": {
      if ("subtype" in message && message.subtype === "init" && !state.initialized) {
        state.initialized = true;
        state.model = message.model;
        if (context.announceOnInit) {
          emit({
            type: "turn_started",
            agent: context.agent,
            session: message.session_id,
            runner: context.runner,
            model: message.model,
          });
        }
      }
      return;
    }
    case "assistant": {
      // The API refused the turn for the plan's limit: the CLI says so in a synthetic message.
      if (message.error === "rate_limit") {
        const said = blocksOf(message.message.content)
          .map((block) =>
            block.type === "text" && typeof block.text === "string" ? block.text : "",
          )
          .join(" ")
          .trim();
        state.limitText = said.length > 0 ? said : "the plan's usage limit";
        state.quota = limitedQuota(state.quota, context.now());
      }
      // After its own retries, Claude Code says `server_error` for a 5xx or a 529, and for a
      // connection that failed or timed out, which has no status.
      if (message.error === "server_error" || message.error === "overloaded") {
        state.serverError = true;
      }
      // The session's own calls say how large it has grown, a sub-agent's are another context, and
      // the CLI's synthetic messages carry no usage.
      if (message.parent_tool_use_id === null) {
        const size = contextOf(message.message.usage);
        if (size > 0) {
          state.contextTokens = size;
        }
      }
      for (const block of blocksOf(message.message.content)) {
        if (block.type === "text" && typeof block.text === "string" && block.text.length > 0) {
          emit({ type: "text", delta: block.text });
        } else if (block.type === "tool_use" && typeof block.name === "string") {
          if (typeof block.id === "string") {
            toolNames.set(block.id, block.name);
          }
          emit({ type: "tool_call", name: block.name, input: block.input });
        }
      }
      return;
    }
    case "user": {
      // The CLI echoes the user messages it takes; the prompt and the steers are not steps.
      if ("isReplay" in message && message.isReplay) {
        return;
      }
      for (const block of blocksOf(message.message.content)) {
        if (block.type === "tool_result" && typeof block.tool_use_id === "string") {
          const output = resultText(block.content);
          emit({
            type: "tool_result",
            name: toolNames.get(block.tool_use_id) ?? "unknown",
            ok: block.is_error !== true,
            ...(output === "" ? {} : { output: capOutput(output) }),
          });
        }
      }
      return;
    }
    case "rate_limit_event": {
      // A report the adapter cannot read is dropped: it never changes how the turn ends.
      try {
        const quota = quotaFromRateLimit(message.rate_limit_info, context.now());
        if (quota !== null) {
          state.quota = mergeQuota(state.quota, quota);
        }
      } catch {
        // The turn's last readable report stands.
      }
      return;
    }
    case "result": {
      state.sawResult = true;
      // Each result counts only its own run, and a turn can run more than once in one process.
      const run = usageOf(message.usage);
      state.usage = addUsage(state.usage, run);
      // Like the cost, `modelUsage` is the session's running total.
      const totals = sessionUsageOf(message.modelUsage);
      if (totals !== undefined) {
        state.heldBefore ??= grownBy(totals, run);
        state.sessionUsage = totals;
      }
      state.totalCostUsd = message.total_cost_usd;
      state.apiError = message.subtype === "success" && message.is_error;
      // Like the error, the latest run decides whether the turn is worth sending again.
      const serverError = state.serverError;
      state.serverError = false;
      state.transient = false;
      if (message.subtype === "success") {
        state.finalText = message.result;
        state.structured = message.structured_output ?? null;
        // A run that ended on an API error is a success marked `is_error`, its text the API's words.
        if (state.apiError) {
          state.exitReason = "error";
          state.error = message.result || "the turn ended on an API error";
          const status = message.api_error_status;
          state.transient = typeof status === "number" ? passesLater(status) : serverError;
        } else {
          // The latest run decides how the turn ended, so an earlier run's error goes with it.
          state.exitReason = "completed";
          state.error = undefined;
        }
        return;
      }
      const detail = message.errors.join("; ");
      switch (message.subtype) {
        case "error_max_structured_output_retries":
          state.exitReason = "completed";
          state.error = `no valid status object: ${detail}`;
          return;
        case "error_max_turns":
          state.exitReason = "error";
          state.error = `turn limit reached: ${detail}`;
          return;
        case "error_max_budget_usd":
          state.exitReason = "error";
          state.error = `budget exhausted: ${detail}`;
          return;
        default:
          state.exitReason = "error";
          state.error = detail || "error during execution";
          return;
      }
    }
    default:
      return;
  }
}

/**
 * Whether the API's status says a minute may cure the refusal: the service failed or was overloaded
 * (5xx, 529), or the request was cut off on its way (499, "Client Closed Request", which Claude Code
 * does not retry). Claude Code puts the refusal's own status on a failed compaction, a 400 for a
 * prompt too long, whatever failed the compaction request, so that stays a refusal.
 */
function passesLater(status: number): boolean {
  return status >= 500 || status === 499;
}

/** Turns a finished turn's state into the result every backend returns, emitting the closing events. */
function finishTurn(
  state: TurnState,
  costUsd: number,
  usage: Usage,
  events: AgentEvent[],
  emit: (event: AgentEvent) => void,
): TurnResult {
  const status = parseTurnStatus(state.structured, state.finalText);
  // A turn the plan's limit refused did no work, so it fails rather than completing without a
  // report, which keeps its digest for the next turn.
  if (
    state.limitText !== undefined &&
    status === null &&
    state.exitReason !== "stopped" &&
    state.exitReason !== "timeout"
  ) {
    state.exitReason = "error";
    state.error = `usage limit reached: ${state.limitText}`;
  }
  if (state.exitReason === "completed" && status === null && state.error === undefined) {
    state.error = "the turn ended without a parsable status object";
  }
  if (state.error !== undefined) {
    emit({ type: "error", message: state.error });
  }
  emit({
    type: "turn_completed",
    usage,
    costUsd,
    status,
    exitReason: state.exitReason,
  });
  return {
    events,
    finalText: state.finalText,
    usage,
    costUsd,
    status,
    exitReason: state.exitReason,
    ...(state.error === undefined ? {} : { error: state.error }),
    ...(state.model === undefined ? {} : { model: state.model }),
    ...(state.sawResult ? { sessionCostUsd: state.totalCostUsd } : {}),
    ...(state.sessionUsage === undefined ? {} : { sessionUsage: state.sessionUsage }),
    ...(state.contextTokens === undefined ? {} : { contextTokens: state.contextTokens }),
    ...(state.quota === undefined ? {} : { quota: state.quota }),
    ...(state.transient && state.limitText === undefined && state.exitReason === "error"
      ? { transient: true }
      : {}),
  };
}

/** An async iterable that a producer pushes into: the SDK reads user messages from it as they arrive. */
class PushSource<T> implements AsyncIterable<T> {
  private readonly queue: T[] = [];
  private waiting: ((result: IteratorResult<T>) => void) | null = null;
  private ended = false;

  push(item: T): void {
    if (this.ended) {
      return;
    }
    if (this.waiting !== null) {
      const resolve = this.waiting;
      this.waiting = null;
      resolve({ value: item, done: false });
      return;
    }
    this.queue.push(item);
  }

  end(): void {
    this.ended = true;
    if (this.waiting !== null) {
      const resolve = this.waiting;
      this.waiting = null;
      resolve({ value: undefined, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () =>
        new Promise<IteratorResult<T>>((resolve) => {
          const item = this.queue.shift();
          if (item !== undefined) {
            resolve({ value: item, done: false });
          } else if (this.ended) {
            resolve({ value: undefined, done: true });
          } else {
            this.waiting = resolve;
          }
        }),
    };
  }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuid(id: string): id is UUID {
  return UUID_PATTERN.test(id);
}

/**
 * What Claude Code says when it cannot resume a session, before it announces the session and before
 * any model call, as 2.1.283 says it for an id with no transcript, or one it cannot read: `No
 * conversation found with session ID: <id>`. Its other refusals of an id cannot come up here: the
 * adapter hands it no id that is not a UUID, and creates a session only under a fresh one.
 */
const LOST_SESSION = /No conversation found with session ID/;

/** Why the CLI could not resume a session, from its words: nothing there to resume, or try again. */
function resumeFailureOf(error: string | undefined): ResumeFailure {
  return error !== undefined && LOST_SESSION.test(error) ? "lost" : "retry";
}

/**
 * A turn on a saved session that ended before the CLI opened it could not resume it: one that
 * failed, and one held up to the turn's limit, as on a transcript the CLI never finishes reading. A
 * stop is the user's decision, not the session's.
 */
function withResumeFailure(result: TurnResult): TurnResult {
  return result.exitReason === "error" || result.exitReason === "timeout"
    ? { ...result, resumeFailed: resumeFailureOf(result.error) }
    : result;
}

/**
 * A turn on a saved session that the CLI never opened, however it ended. A result it saw came
 * before the session, as the zeroed one the CLI writes for a resume it could not make, so it says
 * nothing of the session's running totals: the board keeps the ones it holds. Once the CLI has
 * opened the session, a total of nothing is its own, as after a kill that saved none.
 */
function unopened(result: TurnResult): TurnResult {
  const { sessionCostUsd: _zeroed, sessionUsage: _none, ...rest } = result;
  return withResumeFailure(rest);
}

/**
 * Claude Code takes a session id only as a UUID, and resumes any other value as a session's title,
 * so an id saved as anything else, such as the `unstarted` runners once saved for a conversation
 * whose first turn never reached its CLI, is never handed to it.
 */
function notUuid(session: SessionId): string {
  return `the saved session id ${JSON.stringify(session)} is not a UUID, so Claude Code cannot resume it`;
}

/**
 * A user message for the CLI's streaming input, with an id the CLI echoes when it takes it. A
 * steer goes in with priority `next`, which the CLI folds into the running turn between steps;
 * left unset, the priority may be `later`, which waits for the turn to end, and `now` would
 * interrupt the step in flight.
 */
function userMessage(text: string, uuid: UUID, steer = false): SDKUserMessage {
  return {
    type: "user",
    message: { role: "user", content: text },
    parent_tool_use_id: null,
    uuid,
    ...(steer ? { priority: "next" as const } : {}),
  };
}

/** The id of the user message a message echoes, as the CLI does for each one it takes. */
function echoed(message: SDKMessage): string | null {
  return message.type === "user" && "isReplay" in message && message.isReplay ? message.uuid : null;
}

interface ActiveTurn {
  readonly state: TurnState;
  readonly emit: (event: AgentEvent) => void;
  readonly toolNames: Map<string, string>;
  readonly settle: () => void;
  /**
   * The prompt's id, and whether the CLI has taken it. A resumed session can run a turn of its own
   * first, for a background task left from before, whose result does not end this turn.
   */
  readonly prompt: string;
  promptTaken: boolean;
  /** Steers pushed into the turn and not yet echoed: the turn waits for them before it ends. */
  readonly outstanding: Set<string>;
  stopped: boolean;
}

const INTERRUPT_GRACE_MS = 15_000;

/**
 * A warm Claude Code session: one SDK query over streaming input that stays open between turns.
 * Each pushed user message is a turn that ends with its own result message; the cost and the
 * usage are reported cumulatively by the SDK, from the totals a resumed transcript saved, so the
 * session keeps the running totals and hands back the deltas.
 */
class ClaudeResident implements ResidentSession {
  session: SessionId;
  private readonly source = new PushSource<SDKUserMessage>();
  private readonly stream: QueryStream;
  private readonly pumping: Promise<void>;
  private active: ActiveTurn | null = null;
  private ended = false;
  private endedWith: string | undefined;
  private lastTotalCostUsd: number;
  /** The session's running usage when the last turn ended, unknown for a resumed one the board held none for. */
  private lastSessionUsage: Usage | undefined;
  private model: string | undefined;
  /** Whether the CLI has announced the session, which it does once it has opened it. */
  private opened = false;

  constructor(
    private readonly context: HandlerContext,
    private readonly limits: { timeoutMs: number | null },
    session: SessionId,
    /** Whether the session is a saved one to resume, which the CLI may fail to do. */
    private readonly resuming: boolean,
    costSoFarUsd: number,
    usageSoFar: Usage | undefined,
    queryFn: QueryFn,
    options: Options,
    private readonly record: ((lines: readonly string[]) => Promise<void>) | null,
  ) {
    this.session = session;
    this.lastTotalCostUsd = costSoFarUsd;
    this.lastSessionUsage = usageSoFar;
    this.stream = queryFn({ prompt: this.source, options });
    this.pumping = this.pump();
  }

  private async pump(): Promise<void> {
    const recorded: string[] = [];
    try {
      for await (const message of this.stream) {
        if (this.record !== null) {
          recorded.push(JSON.stringify(message));
        }
        if (message.type === "system" && "subtype" in message && message.subtype === "init") {
          this.session = message.session_id;
          this.model = message.model;
          this.opened = true;
        }
        const turn = this.active;
        if (turn === null) {
          continue;
        }
        const echo = echoed(message);
        if (echo === turn.prompt) {
          turn.promptTaken = true;
          continue;
        }
        if (echo !== null && turn.outstanding.delete(echo)) {
          turn.emit({ type: "steered", steer: echo });
          continue;
        }
        handleMessage(message, this.context, turn.emit, turn.toolNames, turn.state);
        // A steer pushed as the CLI ended its turn runs at once as a continuation; the turn waits for it.
        if (
          message.type === "result" &&
          (turn.stopped || (turn.promptTaken && turn.outstanding.size === 0))
        ) {
          turn.settle();
        }
      }
    } catch (caught) {
      this.endedWith = caught instanceof Error ? caught.message : String(caught);
    } finally {
      this.ended = true;
      if (this.record !== null && recorded.length > 0) {
        await this.record(recorded).catch(() => undefined);
      }
      const turn = this.active;
      if (turn !== null) {
        turn.state.exitReason = "error";
        turn.state.error = this.endedWith ?? "the resident session ended during the turn";
        turn.settle();
      }
    }
  }

  async runTurn(
    prompt: string,
    onEvent?: (event: AgentEvent) => void,
    control?: TurnControl,
  ): Promise<TurnResult> {
    if (this.ended) {
      const said = this.endedWith ?? "the resident session has ended";
      // A CLI that ended before it opened a saved session could not resume it.
      throw this.resuming && !this.opened
        ? new ResumeError(resumeFailureOf(this.endedWith), said)
        : new Error(said);
    }
    if (this.active !== null) {
      throw new Error("a turn is already running on this resident session");
    }
    const events: AgentEvent[] = [];
    const emit = (event: AgentEvent): void => {
      events.push(event);
      onEvent?.(event);
    };
    const state = freshState(this.model);
    const { promise: done, resolve } = Promise.withResolvers<void>();
    const settle = (): void => {
      this.active = null;
      resolve();
    };
    const promptId = randomUUID();
    const turn: ActiveTurn = {
      state,
      emit,
      toolNames: new Map(),
      settle,
      prompt: promptId,
      promptTaken: false,
      outstanding: new Set(),
      stopped: false,
    };
    this.active = turn;
    emit({
      type: "turn_started",
      agent: this.context.agent,
      session: this.session,
      runner: this.context.runner,
      ...(this.model === undefined ? {} : { model: this.model }),
    });

    let timedOut = false;
    const limit = this.limits.timeoutMs;
    const timer =
      limit === null
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            void this.stream.interrupt?.().catch(() => undefined);
            // An interrupt normally yields a result; if none comes, do not wait forever.
            setTimeout(() => {
              if (this.active !== null) {
                this.active.settle();
              }
            }, INTERRUPT_GRACE_MS).unref?.();
          }, limit);
    this.source.push(userMessage(prompt, promptId));
    const detach = control?.attach({
      steer: (steer) => {
        if (this.active !== turn || turn.stopped || !isUuid(steer.id)) {
          return Promise.resolve(false);
        }
        turn.outstanding.add(steer.id);
        this.source.push(userMessage(steer.text, steer.id, true));
        return Promise.resolve(true);
      },
      stop: () => {
        if (this.active !== turn || turn.stopped) {
          return;
        }
        turn.stopped = true;
        void this.stream.interrupt?.().catch(() => undefined);
        setTimeout(() => {
          if (this.active === turn) {
            turn.settle();
          }
        }, INTERRUPT_GRACE_MS).unref?.();
      },
    });
    await done;
    detach?.();
    clearTimeout(timer);

    if (turn.stopped) {
      state.exitReason = "stopped";
      state.error = undefined;
    } else if (timedOut) {
      state.exitReason = "timeout";
      state.error = `turn exceeded ${limit} ms`;
    } else if (!state.sawResult && state.error === undefined) {
      state.error = "the turn ended without a result message";
    }
    const opened = !this.resuming || this.opened;
    const costUsd = Math.max(0, state.totalCostUsd - this.lastTotalCostUsd);
    if (state.sawResult && opened) {
      this.lastTotalCostUsd = state.totalCostUsd;
    }
    // What the session spent between turns, as a background sub-agent that finished, counts here.
    const usage = turnUsage(state, this.lastSessionUsage);
    this.lastSessionUsage = state.sessionUsage ?? this.lastSessionUsage;
    const result = finishTurn(state, costUsd, usage, events, emit);
    return opened ? result : unopened(result);
  }

  async close(): Promise<void> {
    this.source.end();
    this.stream.close?.();
    await Promise.race([
      this.pumping,
      new Promise<void>((resolve) => {
        setTimeout(resolve, 2_000).unref?.();
      }),
    ]);
  }
}

/**
 * The instruction files the account's owner keeps for themselves, as patterns for the CLI to skip.
 * With the project's settings alone it still reads the instructions of every folder above the
 * workspace, and the runner's data directory is by default below the account's home.
 */
function accountInstructions(env: Readonly<Record<string, string | undefined>>): string[] {
  const home = accountHome(env);
  const homes = new Set([home]);
  try {
    homes.add(realpathSync(home));
  } catch {
    // No such folder, so nothing to skip there either.
  }
  return [...homes].flatMap((each) => {
    // The CLI takes no escape in a pattern, so a sign of one in the path matches any character.
    const literal = each.replace(/[\\*?[\]{}()|]/g, "?");
    return ["CLAUDE.md", "AGENTS.md", ".claude/**"].map((name) => path.join(literal, name));
  });
}

/**
 * Claude Code through the Claude Agent SDK: one query per turn resuming the pair's session, or a
 * resident session that stays open between turns. Instructions, permissions, and the board's MCP
 * endpoint travel as options, so no token is written to disk.
 */
export class ClaudeAgentBackend implements AgentBackend {
  readonly kind = "claude" as const;
  readonly steers = true;
  readonly stops = true;
  private readonly queryFn: QueryFn;
  private readonly now: () => Date;

  constructor(private readonly options: ClaudeBackendOptions = {}) {
    this.queryFn = options.queryFn ?? ((params) => query(params));
    this.now = options.now ?? (() => new Date());
  }

  /** The session id is chosen before the CLI starts, so the turn reports it however it ends. */
  newSession(): Promise<SessionId> {
    return Promise.resolve(randomUUID());
  }

  /**
   * The models the CLI offers, each with the effort it runs unset, asked of a query that is closed
   * before it takes a turn.
   */
  async listModels(): Promise<ModelOption[]> {
    const listing = this.ask();
    try {
      const models = (await listing.supportedModels?.()) ?? [];
      return modelOptions(models, await unsetEfforts(listing, models));
    } finally {
      listing.close?.();
    }
  }

  /**
   * The plan quota from the usage read behind `/usage`, asked of a query that is closed before it
   * takes a turn. The read fetches the claude.ai usage endpoint and makes no model call, so it
   * spends none of the quota; it skips the scan of local transcripts that fills the dialog's
   * breakdown. Rejects when this Claude Code cannot read its usage.
   */
  async readQuota(): Promise<CliQuota> {
    const asking = this.ask();
    try {
      const read = asking.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
      if (read === undefined) {
        throw new Error("this Claude Code cannot read its usage");
      }
      return quotaFromUsage(await read.call(asking, { skipBehaviors: true }), this.now());
    } finally {
      asking.close?.();
    }
  }

  /** A query opened only to ask the CLI something: it never sends a prompt, so it makes no turn. */
  private ask(): QueryStream {
    return this.queryFn({
      prompt: silentInput(),
      options: {
        cwd: os.tmpdir(),
        settingSources: [],
        env: subprocessEnv(process.env, this.options.env ?? {}, ""),
        ...(this.options.stderr === undefined ? {} : { stderr: this.options.stderr }),
        ...(this.options.pathToClaudeCodeExecutable === undefined
          ? {}
          : { pathToClaudeCodeExecutable: this.options.pathToClaudeCodeExecutable }),
      },
    });
  }

  /**
   * One turn over streaming input, so the turn can be steered: its prompt is the first message, and
   * each steer is pushed while it runs. The turn ends at a result with no steer outstanding, after
   * which no steer is taken and the input closes; a steer pushed as the CLI ended its turn runs at
   * once in the same process, and the turn ends with that run's result.
   */
  async runTurn(
    request: TurnRequest,
    onEvent?: (event: AgentEvent) => void,
    control?: TurnControl,
  ): Promise<TurnResult> {
    const events: AgentEvent[] = [];
    const emit = (event: AgentEvent): void => {
      events.push(event);
      onEvent?.(event);
    };
    // A saved session is resumed or the turn fails: the server built the prompt for that session,
    // and only it decides that a conversation starts afresh.
    const resuming = !request.newSession;
    if (resuming && !isUuid(request.session)) {
      const refused = freshState();
      refused.error = notUuid(request.session);
      return { ...finishTurn(refused, 0, ZERO_USAGE, events, emit), resumeFailed: "lost" };
    }
    const abort = new AbortController();
    const limit = request.limits.timeoutMs;
    let timedOut = false;
    const timer =
      limit === null
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            abort.abort();
          }, limit);
    let stopTimer: ReturnType<typeof setTimeout> | undefined;
    const toolNames = new Map<string, string>();
    const recorded: string[] = [];
    const state = freshState();
    const context: HandlerContext = {
      agent: request.spec.agent,
      runner: request.spec.runner,
      announceOnInit: true,
      now: this.now,
    };

    const source = new PushSource<SDKUserMessage>();
    const promptId = randomUUID();
    source.push(userMessage(request.prompt, promptId));
    // A resumed session can run a turn of its own before the prompt, for a background task left
    // from before; only a result after the CLI took the prompt can end this turn.
    let promptTaken = false;
    const outstanding = new Set<string>();
    let open = true;
    let stopped = false;
    const stream = this.queryFn({
      prompt: source,
      options: this.buildOptions(request, abort, resuming),
    });
    const detach = control?.attach({
      steer: (steer) => {
        if (!open || !isUuid(steer.id)) {
          return Promise.resolve(false);
        }
        outstanding.add(steer.id);
        source.push(userMessage(steer.text, steer.id, true));
        return Promise.resolve(true);
      },
      stop: () => {
        if (stopped) {
          return;
        }
        stopped = true;
        open = false;
        void stream.interrupt?.().catch(() => undefined);
        // An interrupt normally yields a result; if none comes, the process goes.
        stopTimer = setTimeout(() => abort.abort(), INTERRUPT_GRACE_MS);
        stopTimer.unref?.();
      },
    });

    try {
      for await (const message of stream) {
        if (this.options.recordDir !== undefined) {
          recorded.push(JSON.stringify(message));
        }
        const echo = echoed(message);
        if (echo === promptId) {
          promptTaken = true;
          continue;
        }
        if (echo !== null && outstanding.delete(echo)) {
          emit({ type: "steered", steer: echo });
          continue;
        }
        handleMessage(message, context, emit, toolNames, state);
        if (message.type !== "result") {
          continue;
        }
        if (stopped) {
          // Steers still queued in the CLI would run after the interrupt; the process goes instead.
          open = false;
          source.end();
          stream.close?.();
        } else if (promptTaken && outstanding.size === 0) {
          open = false;
          source.end();
        }
      }
    } catch (caught) {
      // The API's words say why the turn failed; the CLI's exit after them, with code 1, says less.
      if (!abort.signal.aborted && !stopped && !state.apiError) {
        state.exitReason = "error";
        state.error = caught instanceof Error ? caught.message : String(caught);
      }
    } finally {
      open = false;
      detach?.();
      source.end();
      clearTimeout(timer);
      clearTimeout(stopTimer);
    }

    if (this.options.recordDir !== undefined && recorded.length > 0) {
      await this.record(request.spec.agent, recorded);
    }
    if (stopped) {
      state.exitReason = "stopped";
      state.error = undefined;
    } else if (timedOut) {
      state.exitReason = "timeout";
      state.error = `turn exceeded ${limit} ms`;
    } else if (!state.sawResult && state.error === undefined) {
      state.error = "the session ended without a result message";
    }
    // A resumed session's total starts from what its transcript saved: the earlier turns' cost.
    const costSoFarUsd = resuming ? (request.costSoFarUsd ?? 0) : 0;
    const costUsd = state.sawResult ? Math.max(0, state.totalCostUsd - costSoFarUsd) : 0;
    // Its usage too, from the running usage the board holds for it, when it holds one.
    const usage = turnUsage(state, resuming ? request.usageSoFar : ZERO_USAGE);
    const result = finishTurn(state, costUsd, usage, events, emit);
    // The CLI announces a session once it has opened it, and says first why it could not.
    return resuming && !state.initialized ? unopened(result) : result;
  }

  /** A warm session over the SDK's streaming input; every later prompt is one turn on it. */
  startResident(spec: AgentSpec, start: ResidentStart): Promise<ResidentSession> {
    const resuming = !start.newSession;
    if (resuming && !isUuid(start.session)) {
      return Promise.reject(new ResumeError("lost", notUuid(start.session)));
    }
    const request: TurnRequest = {
      spec,
      session: start.session,
      newSession: start.newSession,
      prompt: "",
      instructions: start.instructions,
      mcp: start.mcp,
      limits: start.limits,
      statusSchema: start.statusSchema,
    };
    const context: HandlerContext = {
      agent: spec.agent,
      runner: spec.runner,
      announceOnInit: false,
      now: this.now,
    };
    const record =
      this.options.recordDir === undefined
        ? null
        : (lines: readonly string[]) => this.record(spec.agent, lines);
    return Promise.resolve(
      new ClaudeResident(
        context,
        { timeoutMs: start.limits.timeoutMs },
        start.session,
        resuming,
        resuming ? (start.costSoFarUsd ?? 0) : 0,
        resuming ? start.usageSoFar : ZERO_USAGE,
        this.queryFn,
        this.buildOptions(request, new AbortController(), resuming),
        record,
      ),
    );
  }

  private async record(agent: string, lines: readonly string[]): Promise<void> {
    const dir = this.options.recordDir ?? ".";
    await mkdir(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    await appendFile(
      path.join(dir, `claude-${agent}-${stamp}.jsonl`),
      `${lines.join("\n")}\n`,
      "utf8",
    );
  }

  private buildOptions(request: TurnRequest, abort: AbortController, resuming: boolean): Options {
    const model = request.spec.model ?? this.options.model;
    const effort = claudeEffort(request.spec.effort) ?? this.options.effort;
    const permissionMode = this.options.permissionMode ?? "bypassPermissions";
    return {
      cwd: request.spec.cwd,
      // The home holds memory and skills the agent authors; the board projection is what it searches.
      additionalDirectories: [request.spec.configHome, request.spec.boardDir],
      ...(resuming ? { resume: request.session } : { sessionId: request.session }),
      // A resumed session keeps the system prompt it began with, whatever `append` says, until a
      // compaction; the host's prompt carries a change to the instructions.
      systemPrompt: {
        type: "preset",
        preset: "claude_code",
        append: request.instructions,
        snapshot: true,
      },
      settingSources: ["project"],
      settings: { claudeMdExcludes: accountInstructions({ ...process.env, ...this.options.env }) },
      mcpServers: {
        board: {
          type: "http",
          url: request.mcp.url,
          // The CLI fills the token in from its environment as it connects, so what the SDK sends
          // it names the variable, never the token.
          headers: { Authorization: `Bearer \${${AGENT_TOKEN_ENV}}` },
          alwaysLoad: true,
        },
      },
      // Over stdin in the initialize request, never on the command line, which every process on
      // the machine can read. The SDK's default since 0.3.333, set all the same so no later default
      // moves it; it needs Claude Code 2.1.326 or newer, which the SDK bundles and the runner runs.
      mcpServersDelivery: "initialize",
      // The same way, from 2.1.327. The SDK's default is still the command line, and deprecated.
      settingsDelivery: "initialize",
      strictMcpConfig: true,
      // Every permission is granted; the SDK accepts bypass mode only with the explicit flag.
      permissionMode,
      ...(permissionMode === "bypassPermissions" ? { allowDangerouslySkipPermissions: true } : {}),
      permissionPrompts: "none",
      ...(this.options.allowedTools === undefined
        ? {}
        : { allowedTools: [...this.options.allowedTools] }),
      ...(this.options.disallowedTools === undefined
        ? {}
        : { disallowedTools: [...this.options.disallowedTools] }),
      // The SDK stops a query after maxTurns rounds; leaving it out sets no limit.
      ...(request.limits.maxTurns === null ? {} : { maxTurns: request.limits.maxTurns ?? 60 }),
      ...(request.limits.maxBudgetUsd === undefined
        ? {}
        : { maxBudgetUsd: request.limits.maxBudgetUsd }),
      outputFormat: { type: "json_schema", schema: request.statusSchema },
      // The CLI echoes each user message as it takes it, which is how a steer is known delivered.
      extraArgs: { "replay-user-messages": null },
      abortController: abort,
      env: subprocessEnv(process.env, this.options.env ?? {}, request.mcp.token),
      ...(model === undefined ? {} : { model }),
      ...(effort === undefined ? {} : { effort }),
      ...(this.options.stderr === undefined ? {} : { stderr: this.options.stderr }),
      ...(this.options.pathToClaudeCodeExecutable === undefined
        ? {}
        : { pathToClaudeCodeExecutable: this.options.pathToClaudeCodeExecutable }),
    };
  }
}
