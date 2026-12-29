import { appendFile, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { execa } from "execa";
import {
  CLI_ENV,
  parseTurnStatus,
  ResumeError,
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
  AGENT_TOKEN_ENV,
  capOutput,
  EffortOptionSchema,
  ModelOptionSchema,
  RUNNER_TOKEN_ENV,
  type AgentEvent,
  type CliQuota,
  type EffortOption,
  type ModelOption,
  type ResumeFailure,
  type TurnExitReason,
  type Usage,
} from "@stellaris/shared";
import { isUsageLimit, limitedQuota, mergeSnapshot, quotaFromRead } from "./quota.js";

/**
 * A Codex thread over `codex app-server`: JSON-RPC 2.0 over stdio, one JSON object per line. The
 * process starts once per session, for one cold turn or for a resident session's lifetime;
 * `thread/start` or `thread/resume` opens the thread, and every prompt is a `turn/start` whose
 * items stream back as notifications until `turn/completed`. Approvals never occur: the thread
 * runs with policy `never`.
 */

export interface AppServerProcess {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  readonly exited: Promise<number | null>;
  kill(): void;
}

export type SpawnAppServer = (
  args: readonly string[],
  options: { cwd: string; env: Record<string, string | undefined> },
) => AppServerProcess;

export interface AppServerSessionOptions {
  readonly spawn?: SpawnAppServer | undefined;
  readonly codexPath?: string | undefined;
  readonly model?: string | undefined;
  /** `danger-full-access` runs with no sandbox and no approvals; the other modes keep Codex's sandbox. */
  readonly sandbox: "danger-full-access" | "read-only" | "workspace-write";
  readonly extraConfig?: readonly string[] | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly stderr?: ((line: string) => void) | undefined;
  /** Directory to append the server's raw output to, one file per turn, for fixtures. */
  readonly recordDir?: string | undefined;
  readonly clientVersion?: string | undefined;
  /** The clock quota reports are stamped by; tests inject one. */
  readonly now?: (() => Date) | undefined;
}

type Dict = Record<string, unknown>;

function isDict(value: unknown): value is Dict {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/**
 * What a web search looked for. The item's `query` can be empty, as when the search opened a page
 * or was run from code; its `action` then says what it did.
 */
function searchInput(item: Dict): Record<string, string> {
  const query = str(item["query"]);
  if (query !== undefined && query !== "") {
    return { query };
  }
  const action = isDict(item["action"]) ? item["action"] : {};
  const queries = Array.isArray(action["queries"])
    ? action["queries"].filter((each): each is string => typeof each === "string")
    : [];
  const found = str(action["query"]) ?? (queries.length > 0 ? queries.join(" · ") : undefined);
  const url = str(action["url"]);
  const pattern = str(action["pattern"]);
  return {
    ...(found === undefined ? {} : { query: found }),
    ...(url === undefined ? {} : { url }),
    ...(pattern === undefined ? {} : { pattern }),
  };
}

/** Sessions Codex has not named yet start with this prefix; a thread id replaces it on start. */
export const PENDING_THREAD_PREFIX = "pending-";

/**
 * What the app server says when there is no thread to resume, as 0.162.0 says it: `invalid session
 * id` for an id that is not a thread's, a `pending-` placeholder included; `no rollout found` for
 * one whose rollout file is gone, or was never written, since a thread writes it only once a turn
 * starts; and `failed to read thread` for a rollout it cannot read, empty, garbled, or unreadable.
 */
const LOST_THREAD = /invalid session id|no rollout found|failed to read thread/;

/** Why the app server could not resume a thread, from its words: nothing there to resume, or try again. */
function resumeFailureOf(error: string): ResumeFailure {
  return LOST_THREAD.test(error) ? "lost" : "retry";
}

/**
 * The `codexErrorInfo` codes 0.162.1 and 0.170.0 give a failure on the model service's side, after
 * their own retries ran out. `serverOverloaded` is the one behind "Selected model is at capacity",
 * `policyCapacityUnavailable`, new in 0.170.0, the one behind "Policy-restricted capacity is
 * unavailable", which Codex retries as it retries an overload. `usageLimitExceeded`, the plan's
 * limit, and `gatewaySpendLimitExceeded`, a gateway's spend limit from 0.178.0, are not among
 * them: `isUsageLimit` holds the login for those.
 */
const TRANSIENT_ERRORS = new Set([
  "serverOverloaded",
  "policyCapacityUnavailable",
  "internalServerError",
  "rateLimitExceeded",
  "flexUnavailable",
]);

/** The codes that carry the HTTP status the request failed with, if it got one. */
const HTTP_FAILURES = [
  "httpConnectionFailed",
  "responseStreamConnectionFailed",
  "responseStreamDisconnected",
  "responseTooManyFailedAttempts",
];

/**
 * Codex's words for a request that got no answer (`ConnectionFailedError`), behind any prefix such
 * as a compaction's. Up to 0.165.0 that failure was the only `httpConnectionFailed` with no status;
 * 0.170.0 sends an in-stream `access_program_not_enabled` refusal so too, in the provider's words
 * or "The requested access program is not enabled.", and never retries it itself.
 */
const CONNECTION_FAILED = "Connection failed: ";

/**
 * Codex's words for a stream it gave up on (`Stream`), which it retries itself as a dropped stream
 * and ends as `other` once its retries ran out, behind any prefix such as a compaction's: a body
 * cut on the way, a request sent to a socket that closed, a stream that ended or went silent
 * before its completion, and a failed stream with a code Codex does not know, such as
 * `server_error`, in the provider's words. In 0.162.1 to 0.170.0 the content filter's refusal
 * ends in them too, after the same retries, and is no failure of the service's.
 */
const STREAM_DISCONNECTED = "stream disconnected before completion: ";
const CONTENT_FILTER = "Incomplete response returned, reason: content_filter";

/**
 * Whether an app-server error says the model service turned the turn away for now: one of the
 * codes above, a request that failed with no answer, a 429, or a 5xx, or a stream Codex gave up
 * on. Any other 4xx, a policy, the content filter, the context window, or a sign-in is not worth
 * sending again. A status-less `httpConnectionFailed` is a request with no answer only in Codex's
 * words for one, and an `other` a stream given up on only in Codex's words for that.
 */
export function isTransient(error: unknown): boolean {
  if (!isDict(error)) {
    return false;
  }
  const info = error["codexErrorInfo"];
  if (info === "other") {
    const message = str(error["message"]) ?? "";
    return message.includes(STREAM_DISCONNECTED) && !message.includes(CONTENT_FILTER);
  }
  if (typeof info === "string") {
    return TRANSIENT_ERRORS.has(info);
  }
  if (!isDict(info)) {
    return false;
  }
  for (const kind of HTTP_FAILURES) {
    const failure = info[kind];
    if (isDict(failure)) {
      const status = failure["httpStatusCode"];
      if (typeof status === "number") {
        return status === 429 || status >= 500;
      }
      return (
        kind !== "httpConnectionFailed" || (str(error["message"]) ?? "").includes(CONNECTION_FAILED)
      );
    }
  }
  return false;
}

/**
 * How many bytes of a project's `AGENTS.md` files a thread loads, one budget from the project's
 * root down to the working folder. Past it Codex cuts the text without telling the model, at 32 KiB
 * when unset. 1 MiB is 262,144 tokens at Codex's own estimate of four bytes a token, about what
 * most of its models' windows hold.
 */
const PROJECT_DOC_MAX_BYTES = 1024 * 1024;

const REQUEST_TIMEOUT_MS = 60_000;
const STDERR_TAIL = 20;

export function defaultSpawnAppServer(codexPath: string): SpawnAppServer {
  return (args, options) => {
    const child = execa(codexPath, [...args], {
      cwd: options.cwd,
      env: options.env,
      extendEnv: false,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      reject: false,
    });
    if (child.stdin === null || child.stdout === null || child.stderr === null) {
      throw new Error("codex app-server did not expose stdio pipes");
    }
    return {
      stdin: child.stdin,
      stdout: child.stdout,
      stderr: child.stderr,
      exited: child.then(
        (result) => result.exitCode ?? null,
        () => null,
      ),
      kill: () => {
        child.kill("SIGTERM");
      },
    };
  };
}

interface Pending {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface ClientHandlers {
  readonly notification: (method: string, params: unknown) => void;
  readonly stderr: (line: string) => void;
  /** Every line the server wrote, before it is parsed. */
  readonly line: (line: string) => void;
  readonly exit: () => void;
}

/** The JSON-RPC side: requests with ids, notifications without, and server requests answered with an error. */
class JsonRpcClient {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private closed = false;

  constructor(
    private readonly process: AppServerProcess,
    private readonly handlers: ClientHandlers,
  ) {
    const lines = createInterface({ input: process.stdout, crlfDelay: Infinity });
    lines.on("line", (line) => {
      this.handlers.line(line);
      this.receive(line);
    });
    const errors = createInterface({ input: process.stderr, crlfDelay: Infinity });
    errors.on("line", (line) => this.handlers.stderr(line));
    void (async () => {
      await process.exited;
      this.closed = true;
      for (const [id, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error("codex app-server exited"));
        this.pending.delete(id);
      }
      this.handlers.exit();
    })();
  }

  request(method: string, params: unknown, timeoutMs = REQUEST_TIMEOUT_MS): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new Error("codex app-server is closed"));
    }
    const id = this.nextId++;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`codex app-server did not answer ${method} within ${timeoutMs} ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.write({ id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    this.write({ method, params });
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.process.kill();
  }

  private write(message: Dict): void {
    this.process.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private receive(line: string): void {
    if (line.trim().length === 0) {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (!isDict(parsed)) {
      return;
    }
    const method = str(parsed["method"]);
    const id = parsed["id"];
    if (method !== undefined && typeof id === "number") {
      // A request from the server, such as an approval; nothing here answers those.
      this.write({ id, error: { code: -32601, message: `unsupported request ${method}` } });
      return;
    }
    if (method !== undefined) {
      this.handlers.notification(method, parsed["params"]);
      return;
    }
    if (typeof id !== "number") {
      return;
    }
    const entry = this.pending.get(id);
    if (entry === undefined) {
      return;
    }
    this.pending.delete(id);
    clearTimeout(entry.timer);
    const error = parsed["error"];
    if (isDict(error)) {
      entry.reject(new Error(str(error["message"]) ?? "codex app-server error"));
      return;
    }
    entry.resolve(parsed["result"]);
  }
}

/**
 * A sub-agent call, by a `collabAgentToolCall`'s `tool`, under the name of the Claude Code tool that
 * does the same: `Agent` starts a sub-agent, `SendMessage` gives one a message, `TaskStop` stops one,
 * and `ListAgents` lists them. Claude Code has no call that waits on a sub-agent, whose end it
 * reports by itself, or that reopens a closed one, which a message resumes, so those two keep the
 * names Codex gives the model.
 */
const SUB_AGENT_CALLS = new Map([
  ["spawnAgent", "Agent"],
  ["sendInput", "SendMessage"],
  ["sendMessage", "SendMessage"],
  ["followupTask", "SendMessage"],
  ["closeAgent", "TaskStop"],
  ["interruptAgent", "TaskStop"],
  ["listAgents", "ListAgents"],
  ["wait", "wait_agent"],
  ["resumeAgent", "resume_agent"],
]);

/**
 * A `multi_agent_v2` call that starts, messages, or interrupts a sub-agent reports it as a
 * `subAgentActivity` of a kind, and no `collabAgentToolCall`. `completed` is a sub-agent's turn
 * ending, which is no call.
 */
const SUB_AGENT_ACTIVITIES = new Map([
  ["started", "Agent"],
  ["interacted", "SendMessage"],
  ["interrupted", "TaskStop"],
]);

/**
 * Items whose call is reported when they complete. A web search learns what it looked for as it
 * runs. Codex can start a sub-agent call and return without completing it, as a v1 spawn it refuses
 * once started or a v1 wait whose sub-agent's status fails, and a call left with no result would
 * take the next result of the same tool.
 */
const REPORTED_ON_COMPLETION = new Set(["webSearch", "collabAgentToolCall", "subAgentActivity"]);

/** App-server items use camelCase types; the vocabulary maps onto the same tool names as everywhere else. */
function toolNameOf(item: Dict): string | null {
  switch (item["type"]) {
    case "commandExecution":
      return "Bash";
    case "fileChange":
      return "Edit";
    case "webSearch":
      return "WebSearch";
    case "imageView":
      return "Read";
    case "mcpToolCall": {
      const server = str(item["server"]) ?? "mcp";
      const tool = str(item["tool"]) ?? "tool";
      return `mcp__${server}__${tool}`;
    }
    case "collabAgentToolCall":
      return SUB_AGENT_CALLS.get(str(item["tool"]) ?? "") ?? null;
    case "subAgentActivity":
      return SUB_AGENT_ACTIVITIES.get(str(item["kind"]) ?? "") ?? null;
    default:
      return null;
  }
}

function toolInputOf(item: Dict, name: string): unknown {
  switch (item["type"]) {
    case "commandExecution":
      return { command: item["command"] };
    case "fileChange":
      return { changes: item["changes"] };
    case "webSearch":
      return searchInput(item);
    case "imageView":
      return { path: item["path"] };
    case "mcpToolCall":
      return item["arguments"];
    case "collabAgentToolCall":
    case "subAgentActivity":
      return subAgentInput(item, name);
    default:
      return undefined;
  }
}

/**
 * A sub-agent call's input in the fields of the tool it is named for. It names its sub-agents as
 * the model did: `multi_agent` by thread, `multi_agent_v2` by path. What a v2 call said to one is
 * not reported.
 */
function subAgentInput(item: Dict, name: string): Dict {
  const v2 = item["type"] === "subAgentActivity";
  const agents = v2 ? [str(item["agentPath"]) ?? ""] : subAgentsNamedBy(item);
  const agent = agents.join(", ");
  const prompt = str(item["prompt"]) ?? "";
  switch (name) {
    case "Agent":
      return v2 ? { name: agent } : { prompt };
    case "SendMessage":
      return v2 ? { to: agent } : { to: agent, message: prompt };
    case "TaskStop":
      return { task_id: agent };
    case "resume_agent":
      return { id: agent };
    case "wait_agent":
      return { targets: agents };
    default:
      return {};
  }
}

/** Where each sub-agent a call named stood when it ended, with its last message if it had one. */
function agentStatesOf(raw: unknown): string {
  return Object.entries(isDict(raw) ? raw : {})
    .flatMap(([thread, state]) => {
      if (!isDict(state)) {
        return [];
      }
      const status = `${thread}: ${str(state["status"]) ?? "unknown"}`;
      const message = str(state["message"]);
      return [message === undefined ? status : `${status}\n${message}`];
    })
    .join("\n");
}

function toolOk(item: Dict): boolean {
  const status = item["status"];
  if (status === "failed" || status === "declined") {
    return false;
  }
  if (item["type"] === "commandExecution") {
    const code = item["exitCode"];
    return typeof code !== "number" || code === 0;
  }
  if (item["type"] === "mcpToolCall") {
    return item["error"] === undefined || item["error"] === null;
  }
  return true;
}

/** What a finished tool item returned, as text; file changes carry their diff in the call instead. */
function toolOutputOf(item: Dict): string {
  switch (item["type"]) {
    case "commandExecution": {
      const output = str(item["aggregatedOutput"]) ?? "";
      const code = item["exitCode"];
      return typeof code === "number" && code !== 0 ? `${output}\n(exit ${code})`.trim() : output;
    }
    case "mcpToolCall": {
      const error = item["error"];
      if (isDict(error)) {
        return str(error["message"]) ?? "";
      }
      const result = item["result"];
      const content = isDict(result) && Array.isArray(result["content"]) ? result["content"] : [];
      return content
        .map((block) =>
          isDict(block) && block["type"] === "text"
            ? (str(block["text"]) ?? "")
            : `[${isDict(block) ? (str(block["type"]) ?? "content") : "content"}]`,
        )
        .join("\n");
    }
    // Codex reports an image only once it has read and decoded the file, and the model was given
    // the image itself, which the Claude and Codex adapters show as they show an image block in a
    // result.
    case "imageView":
      return "[image]";
    case "collabAgentToolCall":
      return agentStatesOf(item["agentsStates"]);
    default:
      return "";
  }
}

/** A model's reasoning efforts from `supportedReasoningEfforts`, skipping any the board cannot name. */
function effortsOf(raw: unknown): EffortOption[] {
  return (Array.isArray(raw) ? raw : []).flatMap((option) => {
    const parsed = EffortOptionSchema.safeParse({
      id: isDict(option) ? str(option["reasoningEffort"]) : undefined,
      description: (isDict(option) ? str(option["description"]) : undefined) ?? "",
    });
    return parsed.success ? [parsed.data] : [];
  });
}

function modelOf(raw: unknown): ModelOption | null {
  if (!isDict(raw)) {
    return null;
  }
  const efforts = effortsOf(raw["supportedReasoningEfforts"]);
  const fallback = str(raw["defaultReasoningEffort"]);
  const parsed = ModelOptionSchema.safeParse({
    id: str(raw["model"]) ?? str(raw["id"]),
    name: str(raw["displayName"]) ?? str(raw["model"]) ?? "",
    description: str(raw["description"]) ?? "",
    isDefault: raw["isDefault"] === true,
    efforts,
    ...(efforts.some((effort) => effort.id === fallback) ? { defaultEffort: fallback } : {}),
  });
  return parsed.success ? parsed.data : null;
}

/** The runner's environment for the app server, without the runner's own token, which no turn is given. */
function inheritedEnv(): Record<string, string | undefined> {
  return Object.fromEntries(
    Object.entries(process.env).filter(([key]) => key !== RUNNER_TOKEN_ENV),
  );
}

/**
 * Runs `ask` against an app server started only to answer it, initialized and stopped after: it
 * opens no thread, so it takes no turn.
 */
async function askAppServer<T>(
  options: Omit<AppServerSessionOptions, "sandbox">,
  ask: (client: JsonRpcClient) => Promise<T>,
): Promise<T> {
  const args = ["app-server", "--stdio"];
  for (const override of options.extraConfig ?? []) {
    args.push("-c", override);
  }
  const spawn = options.spawn ?? defaultSpawnAppServer(options.codexPath ?? "codex");
  const child = spawn(args, { cwd: os.tmpdir(), env: { ...inheritedEnv(), ...options.env } });
  const client = new JsonRpcClient(child, {
    notification: () => undefined,
    stderr: (line) => options.stderr?.(line),
    line: () => undefined,
    exit: () => undefined,
  });
  try {
    await client.request("initialize", {
      clientInfo: {
        name: "stellaris",
        title: "Stellaris runner",
        version: options.clientVersion ?? "0.0.0",
      },
      capabilities: null,
    });
    client.notify("initialized", {});
    return await ask(client);
  } finally {
    client.close();
  }
}

/** The models the app server offers, from `model/list` on a server started only to ask. */
export function listAppServerModels(
  options: Omit<AppServerSessionOptions, "sandbox">,
): Promise<ModelOption[]> {
  return askAppServer(options, async (client) => {
    const models: ModelOption[] = [];
    let cursor: string | null = null;
    do {
      const page = await client.request("model/list", {
        includeHidden: false,
        ...(cursor === null ? {} : { cursor }),
      });
      const data = isDict(page) && Array.isArray(page["data"]) ? page["data"] : [];
      for (const raw of data) {
        const model = modelOf(raw);
        if (model !== null) models.push(model);
      }
      cursor = isDict(page) ? (str(page["nextCursor"]) ?? null) : null;
    } while (cursor !== null);
    return models;
  });
}

/**
 * The plan quota from `account/rateLimits/read` on a server started only to ask. The read fetches
 * the account's usage and makes no model call, so it spends none of the quota; it skips the reset
 * credits' details, as the protocol suggests for background reads.
 */
export function readAppServerQuota(
  options: Omit<AppServerSessionOptions, "sandbox">,
): Promise<CliQuota> {
  return askAppServer(options, async (client) =>
    quotaFromRead(
      await client.request("account/rateLimits/read", { excludeResetCreditDetails: true }),
      (options.now ?? (() => new Date()))(),
    ),
  );
}

/** A thread's token totals as the app server counts them, where the input includes the cached input. */
interface ThreadTokens {
  readonly input: number;
  readonly cached: number;
  readonly cacheWrite: number;
  readonly output: number;
}

const NO_TOKENS: ThreadTokens = { input: 0, cached: 0, cacheWrite: 0, output: 0 };

function threadTokensOf(raw: unknown): ThreadTokens {
  const u = isDict(raw) ? raw : {};
  return {
    input: num(u["inputTokens"]),
    cached: num(u["cachedInputTokens"]),
    cacheWrite: num(u["cacheWriteInputTokens"]),
    output: num(u["outputTokens"]),
  };
}

/** The totals less one request's, never below zero. */
function lessTokens(total: ThreadTokens, request: ThreadTokens): ThreadTokens {
  return {
    input: Math.max(0, total.input - request.input),
    cached: Math.max(0, total.cached - request.cached),
    cacheWrite: Math.max(0, total.cacheWrite - request.cacheWrite),
    output: Math.max(0, total.output - request.output),
  };
}

/**
 * What a turn used, from the thread's totals before and after it. The board counts input outside
 * the cache apart from the input read from or written to it, as Claude Code does.
 */
export function turnUsage(before: ThreadTokens, after: ThreadTokens): Usage {
  const grew = (key: keyof ThreadTokens): number => Math.max(0, after[key] - before[key]);
  const cached = grew("cached");
  const cacheWrite = grew("cacheWrite");
  return {
    inputTokens: Math.max(0, grew("input") - cached - cacheWrite),
    outputTokens: grew("output"),
    cacheReadTokens: cached,
    cacheWriteTokens: cacheWrite,
  };
}

/** Another thread's totals as last reported, and how far a turn of this thread has counted them. */
interface OtherThreadTokens {
  total: ThreadTokens;
  counted: ThreadTokens;
}

/**
 * The sub-agent threads an item names: a v1 collab tool call's receivers, filled once a spawn
 * completes, and the thread a `multi_agent_v2` sub-agent's activity is about. Either is reported
 * on the thread that started or addressed it.
 */
function subAgentsNamedBy(item: Dict): string[] {
  if (item["type"] === "subAgentActivity") {
    const thread = str(item["agentThreadId"]);
    return thread === undefined ? [] : [thread];
  }
  if (item["type"] === "collabAgentToolCall" && Array.isArray(item["receiverThreadIds"])) {
    return item["receiverThreadIds"].filter((each): each is string => typeof each === "string");
  }
  return [];
}

interface TurnCollector {
  turnId: string | null;
  finalText: string;
  /** The thread's totals before the turn's first request. */
  baseline: ThreadTokens;
  /** Whether `baseline` is where the thread stood, or a zero that waits for the turn's first update. */
  baselineKnown: boolean;
  status: string | null;
  error: string | undefined;
  readonly started: Set<string>;
  /** What a call reported on completion said as it started, by its item's id. */
  readonly startInputs: Map<string, unknown>;
  readonly emit: (event: AgentEvent) => void;
  readonly settle: () => void;
  /** Steers the app server accepted and has not yet delivered as a user message. */
  readonly outstanding: Set<string>;
  stopped: boolean;
  /** Whether Codex ended the turn for the plan's usage limit or a gateway's spend limit. */
  limited: boolean;
  /** Whether Codex ended the turn on a failure the model service may not repeat in a minute. */
  transient: boolean;
  /**
   * Whether the model answered at all: an item its answer made started or completed in this turn. A
   * turn it never answered used no tokens, whatever the thread's totals say about the turns before it.
   */
  answered: boolean;
  /** The whole input of the turn's latest request in this thread: how large the thread had grown. */
  contextTokens: number | undefined;
}

/**
 * The items Codex or the user makes rather than the model's answer: the prompt and steers, a tool
 * output a client starts a turn with, a hook's prompt, review mode, a compaction, which Codex starts
 * before its own request, refused or not, and a sub-agent's activity, which reports a sub-agent's
 * turn ending under the turn that started it, while a later turn may be running.
 */
const NOT_ANSWERS = new Set([
  "userMessage",
  "functionCallOutput",
  "hookPrompt",
  "enteredReviewMode",
  "exitedReviewMode",
  "contextCompaction",
  "subAgentActivity",
]);

/** How long a turn asked to stop may take to say so before it is ended without its report. */
const STOP_GRACE_MS = 15_000;

export class CodexAppServerSession implements ResidentSession {
  session: SessionId;
  /** The model the app server reported when the thread opened. */
  model: string | undefined;
  private readonly client: JsonRpcClient;
  private active: TurnCollector | null = null;
  /** The thread's totals as last reported, which a resumed thread reports before its first turn. */
  private threadTotal: ThreadTokens = NO_TOKENS;
  /** Whether `threadTotal` is where the thread stands: a new thread's zero, or a total reported. */
  private totalsKnown = false;
  /** Every other thread that reported totals here, a sub-agent of this thread's or not. */
  private readonly others = new Map<string, OtherThreadTokens>();
  /** The sub-agents this thread started or addressed, and theirs in turn: the threads its turns count. */
  private readonly subAgents = new Set<string>();
  /** Threads named by a thread not yet known to be a sub-agent, by the thread that named them. */
  private readonly namedBy = new Map<string, Set<string>>();
  private closed = false;
  private readonly stderrTail: string[] = [];
  private readonly recorded: string[] = [];
  /** The plan quota as the app server last reported it, merged from its sparse updates. */
  private quota: CliQuota | undefined;
  /** Whether the quota changed since a turn last reported it. */
  private quotaFresh = false;

  private constructor(
    private readonly options: AppServerSessionOptions,
    private readonly spec: AgentSpec,
    private readonly start: ResidentStart,
    process: AppServerProcess,
  ) {
    this.session = start.session;
    this.client = new JsonRpcClient(process, {
      notification: (method, params) => this.onNotification(method, params),
      stderr: (line) => {
        this.stderrTail.push(line);
        if (this.stderrTail.length > STDERR_TAIL) this.stderrTail.shift();
        options.stderr?.(line);
      },
      line: (line) => {
        if (options.recordDir !== undefined) this.recorded.push(line);
      },
      exit: () => this.onExit(),
    });
  }

  /** Spawns the app server, initializes it, and opens or resumes the thread. */
  static async start(
    options: AppServerSessionOptions,
    spec: AgentSpec,
    start: ResidentStart,
  ): Promise<CodexAppServerSession> {
    const args = [
      "app-server",
      "--stdio",
      "-c",
      `mcp_servers.board.url=${JSON.stringify(start.mcp.url)}`,
      "-c",
      `mcp_servers.board.bearer_token_env_var=${JSON.stringify(AGENT_TOKEN_ENV)}`,
      "-c",
      'mcp_servers.board.default_tools_approval_mode="approve"',
      "-c",
      `sandbox_mode=${JSON.stringify(options.sandbox)}`,
      "-c",
      'approval_policy="never"',
      "-c",
      `project_doc_max_bytes=${String(PROJECT_DOC_MAX_BYTES)}`,
    ];
    // Codex takes a key's last override, so one given here wins over the adapter's own.
    for (const override of options.extraConfig ?? []) {
      args.push("-c", override);
    }
    const env: Record<string, string | undefined> = {
      ...inheritedEnv(),
      ...options.env,
      ...CLI_ENV,
      [AGENT_TOKEN_ENV]: start.mcp.token,
    };
    const spawn = options.spawn ?? defaultSpawnAppServer(options.codexPath ?? "codex");
    const child = spawn(args, { cwd: spec.cwd, env });
    const session = new CodexAppServerSession(options, spec, start, child);
    try {
      await session.client.request("initialize", {
        clientInfo: {
          name: "stellaris",
          title: "Stellaris runner",
          version: options.clientVersion ?? "0.0.0",
        },
        capabilities: null,
      });
      session.client.notify("initialized", {});
      session.session = await session.openThread();
    } catch (error) {
      session.client.close();
      throw error;
    }
    return session;
  }

  private threadParams(): Dict {
    const model = this.spec.model ?? this.options.model;
    return {
      cwd: this.spec.cwd,
      approvalPolicy: "never",
      sandbox: this.options.sandbox,
      // A resumed thread keeps the developer message it began with until a compaction, which
      // applies these; the host's prompt carries a change to the instructions.
      developerInstructions: this.start.instructions,
      ...(model === undefined ? {} : { model }),
    };
  }

  /**
   * Starts a new conversation's thread, or resumes a saved one. A saved thread is resumed or the
   * session fails before any model call, never replaced: the server built the prompt for that
   * thread, and only it decides that a conversation starts afresh.
   */
  private async openThread(): Promise<string> {
    if (this.start.newSession) {
      this.totalsKnown = true;
      return this.threadIdOf(await this.client.request("thread/start", this.threadParams()));
    }
    let resumed: unknown;
    try {
      resumed = await this.client.request("thread/resume", {
        threadId: this.start.session,
        // Without it the response carries the thread's whole history, which nothing here reads.
        excludeTurns: true,
        ...this.threadParams(),
      });
    } catch (error) {
      const said = error instanceof Error ? error.message : String(error);
      throw new ResumeError(resumeFailureOf(said), said);
    }
    return this.threadIdOf(resumed);
  }

  private threadIdOf(response: unknown): string {
    const thread = isDict(response) ? response["thread"] : undefined;
    const id = isDict(thread) ? str(thread["id"]) : undefined;
    if (id === undefined) {
      throw new Error("codex app-server returned no thread id");
    }
    this.model = isDict(response) ? str(response["model"]) : undefined;
    return id;
  }

  private sandboxPolicy(): Dict {
    if (this.options.sandbox === "danger-full-access") {
      return { type: "dangerFullAccess" };
    }
    if (this.options.sandbox === "read-only") {
      return { type: "readOnly", networkAccess: false };
    }
    return {
      type: "workspaceWrite",
      // A worktree keeps its index and objects in the canonical clone; commits need it writable.
      writableRoots: [...new Set([this.spec.configHome, this.spec.boardDir, this.spec.repoDir])],
      networkAccess: false,
      excludeTmpdirEnvVar: false,
      excludeSlashTmp: false,
    };
  }

  /** A server that dies mid-turn never sends `turn/completed`; the turn ends with what it said last. */
  private onExit(): void {
    const turn = this.active;
    if (turn === null) {
      return;
    }
    const said = this.stderrTail.join("\n").trim();
    turn.error ??= said.length > 0 ? `codex app-server exited: ${said}` : "codex app-server exited";
    turn.settle();
  }

  private async flushRecording(): Promise<void> {
    if (this.options.recordDir === undefined || this.recorded.length === 0) {
      return;
    }
    const lines = this.recorded.splice(0);
    await mkdir(this.options.recordDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    await appendFile(
      path.join(this.options.recordDir, `codex-${this.spec.agent}-${stamp}.jsonl`),
      `${lines.join("\n")}\n`,
      "utf8",
    );
  }

  private now(): Date {
    return (this.options.now ?? (() => new Date()))();
  }

  /**
   * `parent` started or addressed `named`, which is a sub-agent of this thread's when `parent` is
   * this thread or one. The two threads report on their own, in either order, so a thread named
   * before its parent is known waits for it, with whatever it named in turn.
   */
  private noteSubAgent(parent: string, named: string): void {
    if (parent !== this.session && !this.subAgents.has(parent)) {
      this.namedBy.set(parent, (this.namedBy.get(parent) ?? new Set<string>()).add(named));
      return;
    }
    const found = [named];
    for (const thread of found) {
      if (thread === this.session || this.subAgents.has(thread)) continue;
      this.subAgents.add(thread);
      found.push(...(this.namedBy.get(thread) ?? []));
      this.namedBy.delete(thread);
    }
  }

  /**
   * Another thread's totals. The first this server reports of a thread is about one request, before
   * which the thread stood at zero if new, at its saved totals if resumed, and at its parent's if
   * forked from a `legacy` thread.
   */
  private noteOtherTotals(thread: string, raw: unknown): void {
    if (!isDict(raw)) {
      return;
    }
    const total = threadTokensOf(raw["total"]);
    const known = this.others.get(thread);
    if (known === undefined) {
      this.others.set(thread, { total, counted: lessTokens(total, threadTokensOf(raw["last"])) });
    } else {
      known.total = total;
    }
  }

  /**
   * What the sub-agents used since a turn last counted them, which the ending turn counts: a
   * sub-agent's requests after one turn ends count in the next turn on this session.
   */
  private subAgentUsage(): Usage {
    let usage = ZERO_USAGE;
    for (const [thread, tokens] of this.others) {
      if (!this.subAgents.has(thread)) continue;
      usage = addUsage(usage, turnUsage(tokens.counted, tokens.total));
      tokens.counted = tokens.total;
    }
    return usage;
  }

  private onNotification(method: string, params: unknown): void {
    const turn = this.active;
    if (!isDict(params)) {
      return;
    }
    const thread = str(params["threadId"]);
    const finished = method === "item/completed" ? params["item"] : undefined;
    if (thread !== undefined && isDict(finished)) {
      for (const named of subAgentsNamedBy(finished)) this.noteSubAgent(thread, named);
    }
    // The server sends every thread it runs to each connection, a sub-agent's too. Its totals count
    // in the turn (`subAgentUsage`); its turns, items, and failures are none of this thread's.
    if (
      thread !== undefined &&
      thread !== this.session &&
      !this.session.startsWith(PENDING_THREAD_PREFIX)
    ) {
      if (method === "thread/tokenUsage/updated") {
        this.noteOtherTotals(thread, params["tokenUsage"]);
      }
      return;
    }
    // Rate limits come with the requests a turn makes, and between turns on a warm session.
    if (method === "account/rateLimits/updated") {
      // A report the adapter cannot read is dropped: it never stops the reader, or the turn.
      try {
        this.quota = mergeSnapshot(this.quota, params["rateLimits"], this.now(), "turn");
        this.quotaFresh = this.quota !== undefined;
      } catch {
        // The turn's last readable report stands.
      }
      return;
    }
    if (method === "thread/tokenUsage/updated") {
      const usage = params["tokenUsage"];
      if (!isDict(usage)) {
        return;
      }
      this.threadTotal = threadTokensOf(usage["total"]);
      this.totalsKnown = true;
      // `last` is only the latest request. An update about another turn, such as the one a resumed
      // thread sends about its previous turn, says where the thread stood before this one.
      const owner = str(params["turnId"]);
      if (turn === null) {
        return;
      }
      if (turn.turnId === null || (owner !== undefined && owner !== turn.turnId)) {
        turn.baseline = this.threadTotal;
        turn.baselineKnown = true;
      } else if (!turn.baselineKnown) {
        // A resumed thread whose totals never came: the turn's first update of its own says where
        // the thread stood, less the request it reports if the model answered one, and as it is if not.
        turn.baseline = turn.answered
          ? lessTokens(this.threadTotal, threadTokensOf(usage["last"]))
          : this.threadTotal;
        turn.baselineKnown = true;
      }
      // The turn's own latest request says how large the thread had grown, its input counting the
      // cached input within it.
      if (turn.turnId !== null && (owner === undefined || owner === turn.turnId)) {
        const context = threadTokensOf(usage["last"]).input;
        if (context > 0) {
          turn.contextTokens = context;
        }
      }
      return;
    }
    if (turn === null) {
      return;
    }
    switch (method) {
      case "turn/started": {
        const started = params["turn"];
        turn.turnId ??= isDict(started) ? (str(started["id"]) ?? null) : null;
        return;
      }
      case "item/started":
      case "item/completed": {
        const item = params["item"];
        if (!isDict(item)) {
          return;
        }
        const id = str(item["id"]) ?? "";
        // A steer arrives as a user message carrying the id it was sent with.
        if (item["type"] === "userMessage") {
          const steer = str(item["clientId"]);
          if (steer !== undefined && turn.outstanding.delete(steer)) {
            turn.emit({ type: "steered", steer });
          }
          return;
        }
        // A command can run past its request's update, or past the turn, so an answer counts as it
        // starts; one left running by an earlier turn completes under that turn's id.
        const owner = str(params["turnId"]);
        const ours = owner === undefined || turn.turnId === null || owner === turn.turnId;
        if (ours && !NOT_ANSWERS.has(String(item["type"]))) {
          turn.answered = true;
        }
        if (item["type"] === "agentMessage") {
          const text = str(item["text"]) ?? "";
          if (method === "item/completed" && text.length > 0) {
            turn.emit({ type: "text", delta: text });
            turn.finalText = text;
          }
          return;
        }
        const name = toolNameOf(item);
        if (name === null) {
          return;
        }
        if (method !== "item/completed" && REPORTED_ON_COMPLETION.has(String(item["type"]))) {
          // A sub-agent call names its sub-agents fullest as it starts, since a wait's completion
          // names only those that ended; a web search's start is blank.
          if (item["type"] !== "webSearch" && !turn.startInputs.has(id)) {
            turn.startInputs.set(id, toolInputOf(item, name));
          }
          return;
        }
        if (!turn.started.has(id)) {
          turn.started.add(id);
          const input = turn.startInputs.get(id) ?? toolInputOf(item, name);
          turn.startInputs.delete(id);
          turn.emit({ type: "tool_call", name, input });
        }
        if (method === "item/completed") {
          const output = toolOutputOf(item);
          turn.emit({
            type: "tool_result",
            name,
            ok: toolOk(item),
            ...(output === "" ? {} : { output: capOutput(output) }),
          });
        }
        return;
      }
      case "turn/completed": {
        const completed = params["turn"];
        if (!isDict(completed)) {
          return;
        }
        if (turn.turnId !== null && str(completed["id"]) !== turn.turnId) {
          return;
        }
        turn.status = str(completed["status"]) ?? "completed";
        const error = completed["error"];
        if (isDict(error)) {
          turn.error = str(error["message"]) ?? "turn failed";
          turn.limited ||= isUsageLimit(error);
          turn.transient ||= isTransient(error);
        }
        turn.settle();
        return;
      }
      case "error": {
        const error = params["error"];
        const message =
          (isDict(error) ? str(error["message"]) : undefined) ?? "codex app-server error";
        if (params["willRetry"] === true) {
          // Codex retries this itself, such as a dropped stream, and the turn may still complete.
          turn.emit({ type: "error", message: `${message} (retrying)` });
          return;
        }
        turn.error = message;
        turn.limited ||= isUsageLimit(error);
        turn.transient ||= isTransient(error);
        return;
      }
      default:
        return;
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
    const { promise: done, resolve } = Promise.withResolvers<void>();
    const settle = (): void => {
      this.active = null;
      resolve();
    };
    const turn: TurnCollector = {
      turnId: null,
      finalText: "",
      baseline: this.threadTotal,
      baselineKnown: this.totalsKnown,
      status: null,
      error: undefined,
      started: new Set(),
      startInputs: new Map(),
      emit,
      settle,
      outstanding: new Set(),
      stopped: false,
      limited: false,
      transient: false,
      answered: false,
      contextTokens: undefined,
    };
    this.active = turn;
    emit({
      type: "turn_started",
      agent: this.spec.agent,
      session: this.session,
      runner: this.spec.runner,
      ...(this.model === undefined ? {} : { model: this.model }),
    });

    let timedOut = false;
    const limit = this.start.limits.timeoutMs;
    const timer =
      limit === null
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            void this.client
              .request("turn/interrupt", { threadId: this.session, turnId: turn.turnId })
              .catch(() => undefined);
            setTimeout(() => turn.settle(), 15_000).unref?.();
          }, limit);

    let detach: (() => void) | undefined;
    try {
      const started = await this.client.request("turn/start", {
        threadId: this.session,
        input: [{ type: "text", text: prompt, text_elements: [] }],
        cwd: this.spec.cwd,
        approvalPolicy: "never",
        sandboxPolicy: this.sandboxPolicy(),
        outputSchema: this.start.statusSchema,
        ...(this.spec.effort === undefined ? {} : { effort: this.spec.effort }),
      });
      const startedTurn = isDict(started) ? started["turn"] : undefined;
      turn.turnId = isDict(startedTurn) ? (str(startedTurn["id"]) ?? null) : null;
      detach = control?.attach({
        steer: (steer) => this.steer(turn, steer.id, steer.text),
        stop: () => this.stop(turn),
      });
      await done;
    } catch (error) {
      turn.error ??= error instanceof Error ? error.message : String(error);
      turn.settle();
    } finally {
      detach?.();
      clearTimeout(timer);
    }
    await this.flushRecording();

    let exitReason: TurnExitReason;
    if (turn.stopped) {
      exitReason = "stopped";
      turn.error = undefined;
    } else if (timedOut) {
      exitReason = "timeout";
      turn.error = `turn exceeded ${limit} ms`;
    } else if (turn.status === "completed" && turn.error === undefined) {
      exitReason = "completed";
    } else if (turn.status === "interrupted") {
      exitReason = "interrupted";
      turn.error ??= "turn interrupted";
    } else {
      exitReason = "error";
      turn.error ??= "turn failed";
    }
    const status = parseTurnStatus(null, turn.finalText);
    if (exitReason === "completed" && status === null) {
      turn.error = "the turn ended without a parsable status object";
    }
    if (turn.limited && exitReason === "error") {
      turn.error = `usage limit reached: ${turn.error ?? "the plan's usage limit"}`;
      this.quota = limitedQuota(this.quota, this.now());
      this.quotaFresh = true;
    }
    const quota = this.quotaFresh ? this.quota : undefined;
    this.quotaFresh = false;
    if (turn.error !== undefined) {
      emit({ type: "error", message: turn.error });
    }
    const usage = addUsage(
      turn.answered ? turnUsage(turn.baseline, this.threadTotal) : ZERO_USAGE,
      this.subAgentUsage(),
    );
    emit({ type: "turn_completed", usage, costUsd: 0, status, exitReason });
    return {
      events,
      finalText: turn.finalText,
      usage,
      costUsd: 0,
      status,
      exitReason,
      ...(turn.error === undefined ? {} : { error: turn.error }),
      session: this.session,
      ...(this.model === undefined ? {} : { model: this.model }),
      ...(turn.contextTokens === undefined ? {} : { contextTokens: turn.contextTokens }),
      ...(quota === undefined ? {} : { quota }),
      ...(turn.transient && !turn.limited && exitReason === "error" ? { transient: true } : {}),
    };
  }

  /**
   * Input into the running turn. The app server refuses it once that turn is over, or while it is
   * a review or a compaction; one it accepts arrives in the turn as a user message with the id.
   */
  private async steer(turn: TurnCollector, id: string, text: string): Promise<boolean> {
    if (this.active !== turn || turn.stopped || turn.turnId === null) {
      return false;
    }
    turn.outstanding.add(id);
    try {
      await this.client.request("turn/steer", {
        threadId: this.session,
        input: [{ type: "text", text, text_elements: [] }],
        expectedTurnId: turn.turnId,
        clientUserMessageId: id,
      });
      return true;
    } catch {
      turn.outstanding.delete(id);
      return false;
    }
  }

  /** Interrupts the running turn, which the app server ends as interrupted; the turn is `stopped`. */
  private stop(turn: TurnCollector): void {
    if (this.active !== turn || turn.stopped) {
      return;
    }
    turn.stopped = true;
    void this.client
      .request("turn/interrupt", { threadId: this.session, turnId: turn.turnId })
      .catch(() => undefined);
    setTimeout(() => turn.settle(), STOP_GRACE_MS).unref?.();
  }

  async close(): Promise<void> {
    this.closed = true;
    this.client.close();
  }
}
