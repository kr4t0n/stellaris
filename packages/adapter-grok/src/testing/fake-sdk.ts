import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

/**
 * A stand-in for `@cursor/sdk`, loaded by the real session process from the folder a test installs
 * it in. It plays what a real run reported, or lines a test wrote in the same form, and logs what
 * it was asked. Not imported by the adapter itself, and it imports nothing of the package, since
 * Node runs it as it is.
 */

/** One line of a recording: what the SDK opened, sent, or answered, in order. */
export type Line =
  | { readonly k: "msg"; readonly v: Message }
  | { readonly k: "result"; readonly v: Record<string, unknown> }
  | { readonly k: "threw"; readonly v: Failure }
  | {
      readonly k: "open" | "run" | "delta" | "steer" | "cancelled" | "crash" | "stall";
      readonly v?: unknown;
    };

export interface Script {
  /**
   * What each prompt plays, a recording's lines, ended by `result` or `threw`. A `steer` line waits
   * for a steer and answers it, a status of `CANCELLED` waits for a cancel, `crash` ends the
   * process, saying `v`, and `stall` never goes on. One that starts with `stall` never opens.
   */
  readonly lines: readonly Line[];
  /** What each read of the usage record answers, the last one for good; none is a refusal. */
  readonly usage?: readonly unknown[] | undefined;
  /** What `Cursor.me` throws. */
  readonly me?: Failure | undefined;
  readonly models?: readonly unknown[] | undefined;
  /** What a read of the model list throws. */
  readonly listing?: Failure | undefined;
  /** What a sign-in throws once it has given its link; without it, the user approves it. */
  readonly login?: Failure | undefined;
}

export interface Failure {
  readonly name?: string;
  readonly code?: string;
  /** The HTTP status of the service's answer, which the words leave out. */
  readonly status?: number;
  readonly msg: string;
  /** SQLite's result code, which an error of its own has and the SDK's holds as its cause. */
  readonly errcode?: number;
}

/** What the fake logs, one line a call. */
export interface Call {
  readonly call: string;
  readonly [key: string]: unknown;
}

interface Message {
  readonly type: string;
  readonly status?: string;
  readonly [key: string]: unknown;
}

interface SendOptions {
  readonly onDelta?: (args: { update: unknown }) => void;
  readonly outputSchema?: unknown;
  readonly local?: unknown;
}

interface AgentOptions {
  readonly agentId?: string;
  readonly model?: unknown;
  readonly mcpServers?: unknown;
  readonly local: { readonly cwd: string; readonly store: SqliteLocalAgentStore };
}

interface LoginOptions {
  readonly openBrowser: boolean;
  readonly onLoginUrl: (url: string) => void;
}

const script: Script = JSON.parse(readFileSync(process.env["FAKE_SDK_SCRIPT"] ?? "", "utf8"));
let at = 0;
let reads = 0;

function log(call: Call): void {
  appendFileSync(process.env["FAKE_SDK_LOG"] ?? "", `${JSON.stringify(call)}\n`);
}

function thrown(failure: Failure): Error {
  const error = new Error(failure.msg);
  error.name = failure.name ?? "CursorAgentError";
  if (failure.errcode !== undefined) {
    error.cause = Object.assign(new Error(failure.msg), { errcode: failure.errcode });
  }
  const { code, status } = failure;
  return Object.assign(
    error,
    code === undefined ? {} : { code },
    status === undefined ? {} : { status },
  );
}

function next(): Line | undefined {
  const line = script.lines[at];
  at += 1;
  return line;
}

/** Throws where the next line does, else goes past the line that says the call went through. */
function pass(kind: string): void {
  const line = script.lines[at];
  if (line?.k === "threw") {
    at += 1;
    throw thrown(line.v);
  }
  if (line?.k === kind) {
    at += 1;
  }
}

/** The store of `@cursor/sdk/sqlite`, an entry of its own that this file plays too. */
export class SqliteLocalAgentStore {
  readonly root: string;

  private constructor(root: string) {
    this.root = root;
  }

  static open(options: { readonly stateRoot: string }): Promise<SqliteLocalAgentStore> {
    return Promise.resolve(new SqliteLocalAgentStore(options.stateRoot));
  }

  dispose(): Promise<void> {
    log({ call: "store-dispose" });
    return Promise.resolve();
  }
}

class Run {
  private readonly steered = Promise.withResolvers<(outcome: unknown) => void>();
  private readonly cancelled = Promise.withResolvers<void>();
  private readonly over = Promise.withResolvers<"revert_to_followup">();
  private end: Record<string, unknown> = {};
  private readonly options: SendOptions;

  constructor(options: SendOptions) {
    this.options = options;
  }

  async *stream(): AsyncGenerator<Message> {
    for (let line = next(); line !== undefined; line = next()) {
      switch (line.k) {
        case "result":
          this.end = line.v;
          this.over.resolve("revert_to_followup");
          return;
        case "msg":
          if (line.v.type === "status" && line.v.status === "CANCELLED") {
            await this.cancelled.promise;
          }
          yield line.v;
          break;
        case "delta":
          this.options.onDelta?.({ update: line.v });
          break;
        case "steer":
          (await this.steered.promise)(line.v);
          // The model's answer to it comes over the network, after this.
          await new Promise((resolve) => setImmediate(resolve));
          break;
        case "crash":
          process.stderr.write(`${String(line.v)}\n`);
          process.exit(3);
          break;
        case "stall":
          await new Promise(() => undefined);
          break;
        default:
          break;
      }
    }
  }

  wait(): Promise<Record<string, unknown>> {
    const { structured, ...end } = this.end;
    return Promise.resolve({
      ...end,
      ...(structured === undefined ? {} : { structuredOutput: structured }),
    });
  }

  steer(text: string): Promise<unknown> {
    log({ call: "steer", text });
    return Promise.race([
      new Promise((resolve) => this.steered.resolve(resolve)),
      this.over.promise,
    ]);
  }

  cancel(): Promise<void> {
    log({ call: "cancel" });
    this.cancelled.resolve();
    return Promise.resolve();
  }
}

class FakeAgent {
  readonly agentId: string;

  constructor(agentId: string) {
    this.agentId = agentId;
  }

  send(text: string, options: SendOptions = {}): Promise<Run> {
    log({ call: "send", text, outputSchema: options.outputSchema, local: options.local });
    pass("run");
    return Promise.resolve(new Run(options));
  }

  getUsage(): Promise<unknown> {
    const answers = script.usage ?? [];
    const answer = answers[Math.min(reads, answers.length - 1)];
    reads += 1;
    log({ call: "getUsage" });
    return answer === undefined
      ? Promise.reject(thrown({ code: "feature_unavailable", msg: "usage is not available" }))
      : Promise.resolve(answer);
  }

  async [Symbol.asyncDispose](): Promise<void> {
    log({ call: "dispose" });
  }
}

function opened(call: string, id: string, options: AgentOptions): FakeAgent {
  const { store, ...local } = options.local;
  log({
    call,
    id,
    model: options.model,
    mcpServers: options.mcpServers,
    local: { ...local, store: store.root },
    argv: process.argv,
    env: process.env,
    home: homedir(),
  });
  pass("open");
  return new FakeAgent(id);
}

/** Keeps a session as a file of its working folder, as the SDK finds one only from where it began. */
export const Agent = {
  async create(options: AgentOptions): Promise<FakeAgent> {
    const id = options.agentId ?? "agent-none";
    const agent = opened("create", id, options);
    if (script.lines[0]?.k === "stall") {
      await new Promise(() => undefined);
    }
    mkdirSync(options.local.store.root, { recursive: true });
    writeFileSync(path.join(options.local.store.root, id), options.local.cwd);
    return agent;
  },
  async resume(id: string, options: AgentOptions): Promise<FakeAgent> {
    const kept = path.join(options.local.store.root, id);
    if (!existsSync(kept) || readFileSync(kept, "utf8") !== options.local.cwd) {
      throw thrown({ code: "agent_not_found", msg: `Agent ${id} not found` });
    }
    return opened("resume", id, options);
  },
};

export const Cursor = {
  async me(): Promise<unknown> {
    log({ call: "me" });
    if (script.me !== undefined) {
      throw thrown(script.me);
    }
    return { userEmail: "someone@example.com" };
  },
  models: {
    async list(): Promise<unknown> {
      log({ call: "models" });
      if (script.listing !== undefined) {
        throw thrown(script.listing);
      }
      return script.models ?? [];
    },
  },
  auth: {
    /** Keeps the key in the home folder and answers with it, as the SDK does. */
    async login(options: LoginOptions): Promise<unknown> {
      log({ call: "login", openBrowser: options.openBrowser });
      options.onLoginUrl("https://cursor.com/loginDeepControl?challenge=c");
      if (script.login !== undefined) {
        throw thrown(script.login);
      }
      const apiKeyExpiresAtMs = Date.parse("2027-03-30T00:00:00.000Z");
      const kept = path.join(homedir(), ".cursor", "sdk");
      mkdirSync(kept, { recursive: true });
      writeFileSync(path.join(kept, "auth.json"), "a-key");
      return { apiKey: "a-key", apiKeyExpiresAtMs };
    },
  },
};
