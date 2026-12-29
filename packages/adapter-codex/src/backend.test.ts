import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import {
  ResumeError,
  TurnControl,
  type AgentSpec,
  type ResidentStart,
  type TurnRequest,
} from "@stellaris/runner-core";
import type { AgentEvent } from "@stellaris/shared";
import { describe, expect, it, vi } from "vitest";
import { isTransient, type AppServerProcess, type SpawnAppServer } from "./app-server.js";
import { CodexBackend } from "./backend.js";

const spec: AgentSpec = {
  agent: "eng-1",
  project: "demo",
  cli: "codex",
  runner: "server",
  cwd: "/tmp/wt",
  repoDir: "/tmp/repo",
  configHome: "/tmp/home",
  boardDir: "/tmp/board",
};

const start: ResidentStart = {
  session: "pending-1",
  newSession: true,
  instructions: "# eng-1\nYou are an engineer.",
  mcp: { url: "http://127.0.0.1:4700/mcp", token: "stl_turn" },
  limits: { timeoutMs: 5_000, maxTurns: 10 },
  statusSchema: { type: "object" },
};

const GIT_IDENTITY = [
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
] as const;

function request(overrides: Partial<TurnRequest> = {}): TurnRequest {
  return { ...start, spec, prompt: "Do the thing.", ...overrides };
}

/** The limits on a project's `AGENTS.md` a cold turn's and a warm session's app servers are given. */
async function docLimits(extraConfig?: readonly string[]): Promise<string[][]> {
  const cold = fakeAppServer();
  await new CodexBackend({ spawn: cold.spawn, extraConfig }).runTurn(request());
  const warm = fakeAppServer();
  const backend = new CodexBackend({ spawn: warm.spawn, extraConfig });
  const session = await backend.startResident(spec, start);
  await session.close();
  return [cold.spawned(), warm.spawned()].map(({ args }) =>
    args.filter((arg, i) => args[i - 1] === "-c" && arg.startsWith("project_doc_max_bytes=")),
  );
}

/** A turn's two requests of 400 input (100 cached) and 40 output, and a sub-agent's one. */
const PARENT_AND_CHILD = {
  inputTokens: 600 + 7_000,
  outputTokens: 80 + 70,
  cacheReadTokens: 200,
  cacheWriteTokens: 0,
};

const STATUS = (summary: string): string =>
  JSON.stringify({
    summary,
    claimsHeld: [],
    blockedOn: [],
    needsUserDecision: false,
    memoryUpdated: false,
  });

interface Received {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
}

interface SpawnOptions {
  readonly version?: "v1" | "v2";
  readonly by?: string;
  readonly resume?: boolean;
}

interface SubAgentReport {
  readonly thread?: string;
  readonly error?: Record<string, unknown>;
  readonly from?: { inputTokens: number; cachedInputTokens: number; outputTokens: number };
}

interface TurnContext {
  readonly turnId: string;
  readonly turns: number;
  /** An item of this turn, or of another turn's id, as one an earlier turn left running completes. */
  item(
    method: "item/started" | "item/completed",
    item: Record<string, unknown>,
    turnId?: string,
  ): void;
  /**
   * A sub-agent's thread reports, since the server sends every thread it runs to each connection:
   * its turn, its message, one request's totals, the account's rate limits, and its failure when
   * given one. Each report adds a request of 7,000 input and 70 output tokens to the thread's
   * totals, which start at `from` the first time, as a resumed thread's saved totals do.
   */
  subAgent(text: string, report?: SubAgentReport): void;
  /**
   * The model starts a sub-agent: a v1 `spawn_agent` call, whose completion names the new thread,
   * or a `multi_agent_v2` sub-agent's activity. With `resume`, it addresses one an earlier session
   * started: a v1 `resume_agent` call, or a v2 follow-up. On this turn's thread unless `by` names
   * another.
   */
  spawn(child: string, options?: SpawnOptions): void;
  /** One model request finished, which the server reports with the thread's new totals. */
  request(): void;
  complete(status: string, error?: string): void;
  error(message: string, willRetry: boolean): void;
  /**
   * The thread's totals as they stand, for this turn with no request finished, as Codex sends them
   * when a refusal carries rate limits or a compaction starts.
   */
  report(): void;
  /** The turn fails with no further request finished: the totals, then the error and the end. */
  refuse(error: Record<string, unknown>): void;
  exit(stderr: string): void;
}

/** A turn as a real server runs it: a command, a board call, the status message, usage, the end. */
function ordinaryTurn(turn: TurnContext): void {
  const command = { type: "commandExecution", id: "c1", command: "ls" };
  turn.item("item/started", { ...command, status: "inProgress" });
  turn.item("item/completed", {
    ...command,
    status: "completed",
    exitCode: 0,
    aggregatedOutput: "README.md\nsrc\n",
  });
  turn.request();
  turn.item("item/completed", {
    type: "mcpToolCall",
    id: "m1",
    server: "board",
    tool: "post_message",
    status: "completed",
    arguments: { channel: "general" },
    result: { content: [{ type: "text", text: '{"id":"01M"}' }] },
  });
  turn.item("item/completed", {
    type: "agentMessage",
    id: "a1",
    text: STATUS(`answered turn ${turn.turns}`),
  });
  turn.complete("completed");
}

/**
 * A fake `codex app-server`. It answers the handshake, resumes only the threads it knows, and
 * plays each `turn/start` through `turn`; an interrupt ends the running turn as interrupted.
 */
function fakeAppServer(
  script: {
    known?: readonly string[];
    turn?: (turn: TurnContext) => void;
    /** A steer the server accepted for the running turn, as `turn/steer` carried it. */
    steered?: (params: Record<string, unknown>, turn: TurnContext) => void;
    /** Refuses every steer, as the server does for a review or a compaction. */
    refuseSteers?: boolean;
    /**
     * What the server says to resuming a thread it does not know, `no rollout found` unless told,
     * or `exit` to end the process instead, as a server dying at start does.
     */
    refuseResume?: string;
    /** Ends the process at the handshake, before anything is resumed. */
    dieAtStart?: boolean;
    /**
     * Sends no totals on resuming, as codex-cli 0.162.1 does for a `legacy` thread resumed without
     * its turns, and as a live 0.158.0 did once for a `paginated` one.
     */
    noReplay?: boolean;
    /** A sub-agent's thread reports as each `turn/start` arrives, before the server answers it. */
    subAgentAtStart?: { text: string; report?: SubAgentReport };
  } = {},
): {
  spawn: SpawnAppServer;
  received: Received[];
  spawned: () => { args: string[]; cwd: string; env: Record<string, string | undefined> };
  killed: () => number;
} {
  const received: Received[] = [];
  let spawned = { args: [] as string[], cwd: "", env: {} as Record<string, string | undefined> };
  let killed = 0;
  const spawn: SpawnAppServer = (args, options) => {
    spawned = { args: [...args], cwd: options.cwd, env: options.env };
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const { promise: exited, resolve: exit } = Promise.withResolvers<number | null>();
    const send = (message: unknown): void => {
      stdout.write(`${JSON.stringify(message)}\n`);
    };
    let threadId = "thread-7";
    let turns = 0;
    let running: string | null = null;
    let context: TurnContext | null = null;
    // The thread's totals, where the input includes the cached input as the server counts it.
    let total = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
    const usage = (turnId: string, last: typeof total): void => {
      send({
        method: "thread/tokenUsage/updated",
        params: { threadId, turnId, tokenUsage: { total, last } },
      });
    };
    const modelRequest = (turnId: string): void => {
      const last = { inputTokens: 400, cachedInputTokens: 100, outputTokens: 40 };
      total = {
        inputTokens: total.inputTokens + last.inputTokens,
        cachedInputTokens: total.cachedInputTokens + last.cachedInputTokens,
        outputTokens: total.outputTokens + last.outputTokens,
      };
      usage(turnId, last);
    };
    // Each sub-agent thread's totals and the turns it ran, by thread.
    const subAgents = new Map<string, { total: typeof total; turns: number }>();
    // A sub-agent's turn on its own thread, as codex-cli 0.162.1 sends it to every connection: its
    // message, its request's totals, the account's rate limits its request brought, and its end.
    const subAgent = (text: string, report: SubAgentReport = {}): void => {
      const threadOf = report.thread ?? "thread-8";
      const before = subAgents.get(threadOf) ?? {
        total: report.from ?? { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
        turns: 0,
      };
      const last = { inputTokens: 7_000, cachedInputTokens: 0, outputTokens: 70 };
      const after = {
        total: {
          inputTokens: before.total.inputTokens + last.inputTokens,
          cachedInputTokens: before.total.cachedInputTokens + last.cachedInputTokens,
          outputTokens: before.total.outputTokens + last.outputTokens,
        },
        turns: before.turns + 1,
      };
      subAgents.set(threadOf, after);
      const child = {
        threadId: threadOf,
        turnId: `turn-${threadOf.replace("thread-", "")}-${after.turns}`,
      };
      const error = report.error;
      const turn = { id: child.turnId, items: [], status: "inProgress" };
      send({ method: "turn/started", params: { threadId: child.threadId, turn } });
      send({
        method: "item/completed",
        params: { ...child, item: { type: "agentMessage", id: "a8", text } },
      });
      send({
        method: "thread/tokenUsage/updated",
        params: { ...child, tokenUsage: { total: after.total, last } },
      });
      send({
        method: "account/rateLimits/updated",
        params: {
          rateLimits: {
            limitId: "codex",
            primary: { usedPercent: 30, windowDurationMins: 300, resetsAt: 1_792_473_118 },
            secondary: null,
            credits: null,
            planType: null,
          },
        },
      });
      if (error !== undefined) {
        send({ method: "error", params: { ...child, willRetry: false, error } });
      }
      send({
        method: "turn/completed",
        params: {
          threadId: child.threadId,
          turn: { ...turn, status: error === undefined ? "completed" : "failed", error },
        },
      });
    };
    const complete = (turnId: string, status: string, error?: string): void => {
      running = null;
      modelRequest(turnId);
      send({
        method: "turn/completed",
        params: {
          threadId,
          turn: {
            id: turnId,
            items: [],
            status,
            error: error === undefined ? null : { message: error },
          },
        },
      });
    };
    const answer = (message: Received): void => {
      switch (message.method) {
        case "initialize":
          if (script.dieAtStart === true) {
            exit(1);
            return;
          }
          send({ id: message.id, result: { userAgent: "codex-fake" } });
          return;
        case "thread/start":
          send({ id: message.id, result: { thread: { id: threadId }, model: "gpt-5" } });
          return;
        case "thread/resume": {
          const id = String(message.params?.["threadId"]);
          if (!(script.known ?? []).includes(id)) {
            if (script.refuseResume === "exit") {
              exit(1);
              return;
            }
            send({
              id: message.id,
              error: {
                code: -32600,
                message: script.refuseResume ?? `no rollout found for thread id ${id}`,
              },
            });
            return;
          }
          send({ id: message.id, result: { thread: { id }, model: "gpt-5" } });
          threadId = id;
          total = { inputTokens: 5_000, cachedInputTokens: 4_000, outputTokens: 500 };
          if (script.noReplay === true) {
            return;
          }
          // A resumed thread reports where it stood, about the turn it last ran.
          usage("turn-0", { inputTokens: 1_000, cachedInputTokens: 800, outputTokens: 50 });
          return;
        }
        case "model/list":
          send({
            id: message.id,
            result:
              message.params?.["cursor"] === "page-2"
                ? {
                    data: [{ id: "gpt-6-luna", model: "gpt-6-luna", displayName: "GPT-6-Luna" }],
                    nextCursor: null,
                  }
                : {
                    data: [
                      {
                        id: "gpt-6-astra",
                        model: "gpt-6-astra",
                        displayName: "GPT-6-Astra",
                        description: "Frontier intelligence.",
                        isDefault: true,
                        supportedReasoningEfforts: [
                          { reasoningEffort: "low", description: "Fast." },
                          { reasoningEffort: "xhigh", description: "Thorough." },
                          { reasoningEffort: "Not One", description: "Skipped." },
                        ],
                        defaultReasoningEffort: "xhigh",
                      },
                      { id: "broken", model: "has space", displayName: "Broken" },
                    ],
                    nextCursor: "page-2",
                  },
          });
          return;
        case "turn/interrupt":
          send({ id: message.id, result: {} });
          if (running !== null) complete(running, "interrupted");
          return;
        case "turn/steer":
          if (running === null || message.params?.["expectedTurnId"] !== running) {
            send({ id: message.id, error: { code: -32600, message: "no active turn to steer" } });
            return;
          }
          if (script.refuseSteers === true) {
            send({
              id: message.id,
              error: { code: -32600, message: "active turn is not steerable" },
            });
            return;
          }
          send({ id: message.id, result: { turnId: running } });
          if (context !== null && message.params !== undefined) {
            script.steered?.(message.params, context);
          }
          return;
        case "turn/start": {
          if (script.subAgentAtStart !== undefined) {
            subAgent(script.subAgentAtStart.text, script.subAgentAtStart.report);
          }
          turns += 1;
          const turnId = `turn-${turns}`;
          running = turnId;
          send({
            id: message.id,
            result: { turn: { id: turnId, items: [], status: "inProgress" } },
          });
          send({
            method: "turn/started",
            params: { threadId, turn: { id: turnId, items: [], status: "inProgress" } },
          });
          context = {
            turnId,
            turns,
            item: (method, item, owner) =>
              send({ method, params: { threadId, turnId: owner ?? turnId, item } }),
            subAgent,
            spawn: (child, how = {}) => {
              // The naming thread's items come under its own turn: the fake's last for a sub-agent.
              const by = how.by ?? threadId;
              const owner =
                by === threadId
                  ? turnId
                  : `turn-${by.replace("thread-", "")}-${subAgents.get(by)?.turns ?? 1}`;
              const at = { threadId: by, turnId: owner };
              if (how.version === "v2") {
                const item = {
                  type: "subAgentActivity",
                  id: `call_${child}`,
                  kind: how.resume === true ? "interacted" : "started",
                  agentThreadId: child,
                  agentPath: `/root/${child}`,
                  model: "gpt-5",
                  reasoningEffort: null,
                };
                send({ method: "item/started", params: { ...at, item } });
                send({ method: "item/completed", params: { ...at, item } });
                return;
              }
              // A resume names its thread from the start, a spawn only once the thread exists.
              const resume = how.resume === true;
              const call = {
                type: "collabAgentToolCall",
                id: `call_${child}`,
                tool: resume ? "resumeAgent" : "spawnAgent",
                senderThreadId: by,
                prompt: "Look into it.",
                model: "gpt-5",
                reasoningEffort: "medium",
              };
              send({
                method: "item/started",
                params: {
                  ...at,
                  item: {
                    ...call,
                    status: "inProgress",
                    receiverThreadIds: resume ? [child] : [],
                    agentsStates: {},
                  },
                },
              });
              send({
                method: "item/completed",
                params: {
                  ...at,
                  item: {
                    ...call,
                    status: "completed",
                    receiverThreadIds: [child],
                    agentsStates: { [child]: { status: "pendingInit", message: null } },
                  },
                },
              });
            },
            request: () => modelRequest(turnId),
            complete: (status, error) => complete(turnId, status, error),
            error: (said, willRetry) =>
              send({
                method: "error",
                params: { threadId, turnId, willRetry, error: { message: said } },
              }),
            report: () =>
              usage(turnId, { inputTokens: 1_000, cachedInputTokens: 800, outputTokens: 50 }),
            refuse: (error) => {
              running = null;
              usage(turnId, { inputTokens: 1_000, cachedInputTokens: 800, outputTokens: 50 });
              send({ method: "error", params: { threadId, turnId, willRetry: false, error } });
              send({
                method: "turn/completed",
                params: { threadId, turn: { id: turnId, items: [], status: "failed", error } },
              });
            },
            exit: (said) => {
              stderr.write(`${said}\n`);
              setTimeout(() => exit(1), 5);
            },
          };
          (script.turn ?? ordinaryTurn)(context);
          return;
        }
        default:
          return;
      }
    };
    let buffer = "";
    stdin.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      let newline = buffer.indexOf("\n");
      while (newline !== -1) {
        // The fake trusts its own client's input.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
        const message = JSON.parse(buffer.slice(0, newline)) as Received;
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        received.push(message);
        answer(message);
      }
    });
    const process: AppServerProcess = {
      stdin,
      stdout,
      stderr,
      exited,
      kill: () => {
        killed += 1;
        exit(null);
      },
    };
    return process;
  };
  return { spawn, received, spawned: () => spawned, killed: () => killed };
}

function paramsOf(received: Received[], method: string): Record<string, unknown> | undefined {
  return received.find((m) => m.method === method)?.params;
}

/** A `multi_agent` call of a tool on thread-8, completed, with what the case changes. */
function collabCall(id: string, tool: string, more: Record<string, unknown> = {}) {
  return {
    type: "collabAgentToolCall",
    id,
    tool,
    status: "completed",
    senderThreadId: "thread-1",
    receiverThreadIds: ["thread-8"],
    prompt: null,
    model: null,
    reasoningEffort: null,
    agentsStates: {},
    ...more,
  };
}

describe("CodexBackend cold turns", () => {
  it("starts a server, opens a thread, runs one turn, and stops the server", async () => {
    const fake = fakeAppServer();
    const result = await new CodexBackend({ spawn: fake.spawn }).runTurn(request());

    expect(fake.received.map((m) => m.method)).toEqual([
      "initialize",
      "initialized",
      "thread/start",
      "turn/start",
    ]);
    expect(fake.killed()).toBe(1);
    expect(result.exitReason).toBe("completed");
    expect(result.session).toBe("thread-7");
    expect(result.model).toBe("gpt-5");
    expect(result.status?.summary).toBe("answered turn 1");
    // Two requests, each 400 input tokens of which 100 cached, counted apart as Claude Code does.
    expect(result.usage).toEqual({
      inputTokens: 600,
      outputTokens: 80,
      cacheReadTokens: 200,
      cacheWriteTokens: 0,
    });
    expect(result.events.map((e) => e.type)).toEqual([
      "turn_started",
      "tool_call",
      "tool_result",
      "tool_call",
      "tool_result",
      "text",
      "turn_completed",
    ]);
    expect(result.events[0]).toMatchObject({ session: "thread-7", model: "gpt-5" });
    expect(result.events.filter((e) => e.type === "tool_call").map((e) => e.name)).toEqual([
      "Bash",
      "mcp__board__post_message",
    ]);
    expect(result.events.flatMap((e) => (e.type === "tool_result" ? [e.output] : []))).toEqual([
      "README.md\nsrc\n",
      '{"id":"01M"}',
    ]);

    expect(paramsOf(fake.received, "thread/start")).toEqual({
      cwd: "/tmp/wt",
      approvalPolicy: "never",
      sandbox: "danger-full-access",
      developerInstructions: start.instructions,
    });
    const turnStart = paramsOf(fake.received, "turn/start");
    expect(turnStart).toMatchObject({
      threadId: "thread-7",
      cwd: "/tmp/wt",
      approvalPolicy: "never",
      sandboxPolicy: { type: "dangerFullAccess" },
      outputSchema: { type: "object" },
    });
    // The instructions live on the thread, so the prompt travels alone.
    expect(turnStart?.["input"]).toEqual([
      { type: "text", text: "Do the thing.", text_elements: [] },
    ]);
  });

  it("runs each turn at the citizen's effort, and at the model's own without one", async () => {
    const set = fakeAppServer();
    await new CodexBackend({ spawn: set.spawn }).runTurn(
      request({ spec: { ...spec, effort: "xhigh" } }),
    );
    expect(paramsOf(set.received, "turn/start")?.["effort"]).toBe("xhigh");
    const unset = fakeAppServer();
    await new CodexBackend({ spawn: unset.spawn }).runTurn(request());
    expect(paramsOf(unset.received, "turn/start")).not.toHaveProperty("effort");
  });

  it("hands the server the board endpoint and the token", async () => {
    const fake = fakeAppServer();
    await new CodexBackend({ spawn: fake.spawn, model: "gpt-5.3-codex" }).runTurn(request());
    const { args, cwd, env } = fake.spawned();
    expect(args[0]).toBe("app-server");
    expect(args).toContain(`mcp_servers.board.url="http://127.0.0.1:4700/mcp"`);
    expect(args).toContain(`mcp_servers.board.bearer_token_env_var="STELLARIS_AGENT_TOKEN"`);
    expect(args).toContain('mcp_servers.board.default_tools_approval_mode="approve"');
    expect(args).toContain('approval_policy="never"');
    expect(cwd).toBe("/tmp/wt");
    expect(env["STELLARIS_AGENT_TOKEN"]).toBe("stl_turn");
    expect(paramsOf(fake.received, "thread/start")).toMatchObject({ model: "gpt-5.3-codex" });
  });

  it("raises the limit on a project's AGENTS.md, cold and warm, where an extra override still wins", async () => {
    const raised = "project_doc_max_bytes=1048576";
    expect(await docLimits()).toEqual([[raised], [raised]]);
    // Codex takes the last of a key's overrides.
    const extra = "project_doc_max_bytes=65536";
    expect(await docLimits([extra])).toEqual([
      [raised, extra],
      [raised, extra],
    ]);
  });

  it("gives the server the runner's environment with husky off, no git identity, and no runner token, cold or warm", async () => {
    // Whatever identity the test process inherited is the runner's own, which would pass through.
    for (const name of GIT_IDENTITY) {
      vi.stubEnv(name, undefined);
    }
    vi.stubEnv("STELLARIS_TEST_RUNNER_ENV", "kept");
    // The runner's own token, which a turn would otherwise read from its shell's environment.
    vi.stubEnv("STELLARIS_RUNNER_TOKEN", "stl_runner");
    // husky's install would point the clone's hooks away from the runner's guard.
    vi.stubEnv("HUSKY", "1");
    try {
      const cold = fakeAppServer();
      await new CodexBackend({ spawn: cold.spawn, env: { EXTRA: "set", HUSKY: "1" } }).runTurn(
        request(),
      );
      const warm = fakeAppServer();
      const session = await new CodexBackend({
        spawn: warm.spawn,
        env: { EXTRA: "set", HUSKY: "1" },
      }).startResident(spec, start);
      await session.runTurn("hello");
      await session.close();
      for (const { env } of [cold.spawned(), warm.spawned()]) {
        expect(env).toMatchObject({
          STELLARIS_TEST_RUNNER_ENV: "kept",
          EXTRA: "set",
          HUSKY: "0",
          STELLARIS_AGENT_TOKEN: "stl_turn",
        });
        for (const name of GIT_IDENTITY) {
          expect(env).not.toHaveProperty(name);
        }
        expect(env).not.toHaveProperty("STELLARIS_RUNNER_TOKEN");
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("resumes a known thread with its instructions, counting none of its earlier turns", async () => {
    const fake = fakeAppServer({ known: ["thread-3"] });
    const backend = new CodexBackend({ spawn: fake.spawn });
    const resumed = await backend.runTurn(request({ session: "thread-3", newSession: false }));
    expect(resumed.session).toBe("thread-3");
    // The thread's earlier turns, which it reports on resuming, are not this turn's.
    expect(resumed.usage).toEqual({
      inputTokens: 600,
      outputTokens: 80,
      cacheReadTokens: 200,
      cacheWriteTokens: 0,
    });
    expect(paramsOf(fake.received, "thread/resume")).toMatchObject({
      threadId: "thread-3",
      excludeTurns: true,
      developerInstructions: start.instructions,
    });
    expect(fake.received.some((m) => m.method === "thread/start")).toBe(false);
  });

  it("counts only a resumed turn's own requests when the thread's totals never came", async () => {
    const fake = fakeAppServer({ known: ["thread-3"], noReplay: true });
    const backend = new CodexBackend({ spawn: fake.spawn });
    const resumed = await backend.runTurn(request({ session: "thread-3", newSession: false }));
    expect(resumed.exitReason).toBe("completed");
    // As when the thread reports its totals on resuming: two requests, none of the earlier turns.
    expect(resumed.usage).toEqual({
      inputTokens: 600,
      outputTokens: 80,
      cacheReadTokens: 200,
      cacheWriteTokens: 0,
    });
    expect(fake.received.filter((m) => m.method === "thread/resume")).toHaveLength(1);
  });

  it("counts a request whose only item is a command still running when a refusal follows", async () => {
    // A command that outlives its yield starts before its request's update and completes later, or
    // never within the turn, as codex-cli 0.158.0 and 0.162.1 ran one against a stub.
    const command = {
      type: "commandExecution",
      id: "c1",
      command: "sleep 20",
      status: "inProgress",
    };
    const overloaded = {
      message: "Selected model is at capacity.",
      codexErrorInfo: "serverOverloaded",
    };
    const refusedAfter = fakeAppServer({
      turn: (turn) => {
        turn.item("item/started", command);
        turn.request();
        turn.refuse(overloaded);
      },
    });
    const refused = await new CodexBackend({ spawn: refusedAfter.spawn }).runTurn(request());
    expect(refused).toMatchObject({ exitReason: "error", transient: true });
    expect(refused.usage).toEqual({
      inputTokens: 300,
      outputTokens: 40,
      cacheReadTokens: 100,
      cacheWriteTokens: 0,
    });
  });

  it("counts a resumed turn's first request when its only item is a command still running and no totals came", async () => {
    const command = {
      type: "commandExecution",
      id: "c1",
      command: "sleep 6",
      status: "inProgress",
    };
    const noTotals = fakeAppServer({
      known: ["thread-3"],
      noReplay: true,
      turn: (turn) => {
        turn.item("item/started", command);
        turn.request();
        turn.item("item/completed", { type: "agentMessage", id: "a1", text: STATUS("done") });
        turn.complete("completed");
      },
    });
    const resumed = await new CodexBackend({ spawn: noTotals.spawn }).runTurn(
      request({ session: "thread-3", newSession: false }),
    );
    expect(resumed.usage).toEqual({
      inputTokens: 600,
      outputTokens: 80,
      cacheReadTokens: 200,
      cacheWriteTokens: 0,
    });
  });

  it("counts no compaction as an answer, since Codex starts it before its own request", async () => {
    // As codex-cli 0.158.0 and 0.162.1 compact before a turn's first request: the compaction starts,
    // the totals come as they stand, it completes, and then the turn's one request.
    const fake = fakeAppServer({
      known: ["thread-3"],
      noReplay: true,
      turn: (turn) => {
        turn.item("item/started", { type: "contextCompaction", id: "cc1" });
        turn.report();
        turn.item("item/completed", { type: "contextCompaction", id: "cc1" });
        turn.item("item/completed", { type: "agentMessage", id: "a1", text: STATUS("done") });
        turn.complete("completed");
      },
    });
    const compacted = await new CodexBackend({ spawn: fake.spawn }).runTurn(
      request({ session: "thread-3", newSession: false }),
    );
    expect(compacted.usage).toEqual({
      inputTokens: 300,
      outputTokens: 40,
      cacheReadTokens: 100,
      cacheWriteTokens: 0,
    });
  });

  it("counts no sub-agent's report as an answer, whichever turn it comes under", async () => {
    // codex-cli 0.162.1 reports a sub-agent's turn ending under the parent's turn that started it,
    // which may be over, on whatever turn the parent is running.
    const activity = {
      type: "subAgentActivity",
      id: "subagent-completed-turn-8-1",
      kind: "completed",
      agentThreadId: "thread-8",
      agentPath: "/root/worker",
    };
    const overloaded = {
      message: "Selected model is at capacity.",
      codexErrorInfo: "serverOverloaded",
    };
    for (const owner of [undefined, "turn-0"]) {
      const report = (turn: TurnContext): void => {
        turn.item("item/started", activity, owner);
        turn.item("item/completed", activity, owner);
      };
      const refusing = fakeAppServer({
        known: ["thread-3"],
        noReplay: true,
        turn: (turn) => {
          report(turn);
          turn.refuse(overloaded);
        },
      });
      const refused = await new CodexBackend({ spawn: refusing.spawn }).runTurn(
        request({ session: "thread-3", newSession: false }),
      );
      expect(refused).toMatchObject({ exitReason: "error", transient: true });
      expect(refused.usage).toEqual({
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      });

      // Then the totals as they stand, and the model's one request.
      const answering = fakeAppServer({
        known: ["thread-3"],
        noReplay: true,
        turn: (turn) => {
          report(turn);
          turn.report();
          turn.item("item/completed", { type: "agentMessage", id: "a1", text: STATUS("done") });
          turn.complete("completed");
        },
      });
      const answered = await new CodexBackend({ spawn: answering.spawn }).runTurn(
        request({ session: "thread-3", newSession: false }),
      );
      expect(answered.usage).toEqual({
        inputTokens: 300,
        outputTokens: 40,
        cacheReadTokens: 100,
        cacheWriteTokens: 0,
      });
    }
  });

  it("counts no tool output a turn starts with as an answer", async () => {
    // Codex records a client's tool output as the turn's input and reports it as an item.
    const fake = fakeAppServer({
      known: ["thread-3"],
      noReplay: true,
      turn: (turn) => {
        const output = { type: "functionCallOutput", id: "o1", name: "lookup", namespace: null };
        turn.item("item/started", { ...output, output: "" });
        turn.item("item/completed", { ...output, output: "found" });
        turn.refuse({ message: "Codex ran out of room.", codexErrorInfo: "contextWindowExceeded" });
      },
    });
    const refused = await new CodexBackend({ spawn: fake.spawn }).runTurn(
      request({ session: "thread-3", newSession: false }),
    );
    expect(refused.exitReason).toBe("error");
    expect(refused.usage).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
  });

  it("counts no command an earlier turn left running as this turn's answer", async () => {
    // On a warm 0.162.1 session, a command started in one turn completed in the next under its own.
    const fake = fakeAppServer({
      known: ["thread-3"],
      noReplay: true,
      turn: (turn) => {
        const command = { type: "commandExecution", id: "c0", command: "sleep 8" };
        turn.item("item/completed", { ...command, status: "completed", exitCode: 0 }, "turn-0");
        turn.refuse({
          message: "Selected model is at capacity.",
          codexErrorInfo: "serverOverloaded",
        });
      },
    });
    const refused = await new CodexBackend({ spawn: fake.spawn }).runTurn(
      request({ session: "thread-3", newSession: false }),
    );
    expect(refused.exitReason).toBe("error");
    expect(refused.usage).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
  });

  it("counts a sub-agent's requests in the turn, and none of its turn, message, or failure", async () => {
    // A sub-agent the model spawns runs on a thread of its own, which 0.162.1 sends here too.
    for (const version of ["v1", "v2"] as const) {
      const fake = fakeAppServer({
        turn: (turn) => {
          turn.spawn("thread-8", { version });
          turn.request();
          turn.item("item/completed", { type: "agentMessage", id: "a1", text: STATUS("parent") });
          turn.subAgent(STATUS("child"), {
            error: {
              message: "Selected model is at capacity.",
              codexErrorInfo: "serverOverloaded",
            },
          });
          turn.complete("completed");
        },
      });
      const result = await new CodexBackend({ spawn: fake.spawn }).runTurn(request());
      expect(result.exitReason).toBe("completed");
      expect(result.error).toBeUndefined();
      expect(result.transient).toBeUndefined();
      expect(result.status?.summary).toBe("parent");
      // The parent's two requests, 600 / 80 / 200, and the sub-agent's one.
      expect(result.usage).toEqual(PARENT_AND_CHILD);
      // The rate limits name no thread: they are the account's, whichever thread's request brought them.
      expect(result.quota?.windows).toMatchObject([
        { key: "primary", minutes: 300, usedPercent: 30 },
      ]);
    }
  });

  it("counts no thread that none of its own started or addressed", async () => {
    const fake = fakeAppServer({
      turn: (turn) => {
        turn.spawn("thread-8");
        turn.subAgent(STATUS("child"));
        // A thread no item of this one's named, and one that thread started.
        turn.subAgent(STATUS("stranger"), { thread: "thread-9" });
        turn.spawn("thread-10", { by: "thread-9" });
        turn.subAgent(STATUS("stranger's"), { thread: "thread-10" });
        ordinaryTurn(turn);
      },
    });
    const result = await new CodexBackend({ spawn: fake.spawn }).runTurn(request());
    expect(result.usage).toEqual(PARENT_AND_CHILD);
  });

  it("counts a sub-agent resumed from an earlier session by what it grew since", async () => {
    // A resumed sub-agent's first totals here include its saved ones, which an earlier turn counted.
    for (const version of ["v1", "v2"] as const) {
      const fake = fakeAppServer({
        known: ["thread-3"],
        turn: (turn) => {
          turn.spawn("thread-8", { version, resume: true });
          turn.subAgent(STATUS("child"), {
            from: { inputTokens: 50_000, cachedInputTokens: 20_000, outputTokens: 900 },
          });
          ordinaryTurn(turn);
        },
      });
      const result = await new CodexBackend({ spawn: fake.spawn }).runTurn(
        request({ session: "thread-3", newSession: false }),
      );
      expect(result.usage).toEqual(PARENT_AND_CHILD);
    }
  });

  it("counts a nested sub-agent once, whichever thread is named first", async () => {
    for (const version of ["v1", "v2"] as const) {
      for (const order of ["parent first", "child first"] as const) {
        const fake = fakeAppServer({
          turn: (turn) => {
            const parent = (): void => turn.spawn("thread-8", { version });
            const child = (): void => turn.spawn("thread-9", { version, by: "thread-8" });
            if (order === "parent first") parent();
            turn.subAgent(STATUS("child"));
            child();
            if (order === "child first") parent();
            turn.subAgent(STATUS("grandchild"), { thread: "thread-9" });
            turn.subAgent(STATUS("child again"));
            ordinaryTurn(turn);
          },
        });
        const result = await new CodexBackend({ spawn: fake.spawn }).runTurn(request());
        // The parent's 600 / 80 / 200, the child's two requests, and the grandchild's one.
        expect(result.usage, `${version}, ${order}`).toEqual({
          inputTokens: 600 + 3 * 7_000,
          outputTokens: 80 + 3 * 70,
          cacheReadTokens: 200,
          cacheWriteTokens: 0,
        });
      }
    }
  });

  it("reads none of a sub-agent's turn that comes before the server answers the turn's start", async () => {
    // On a warm session, a sub-agent of the turn before may end while the next turn has no id yet.
    const fake = fakeAppServer({
      subAgentAtStart: {
        text: STATUS("child"),
        report: {
          error: { message: "Selected model is at capacity.", codexErrorInfo: "serverOverloaded" },
        },
      },
    });
    const result = await new CodexBackend({ spawn: fake.spawn }).runTurn(request());
    expect(result.exitReason).toBe("completed");
    expect(result.error).toBeUndefined();
    expect(result.transient).toBeUndefined();
    expect(result.status?.summary).toBe("answered turn 1");
    expect(result.usage).toEqual({
      inputTokens: 600,
      outputTokens: 80,
      cacheReadTokens: 200,
      cacheWriteTokens: 0,
    });
  });

  it("starts from the totals the resumed thread reports about itself while the resume is in flight", async () => {
    // The only update before the turn's first item is a request's: with no totals from the resume,
    // it would set the starting point past that request.
    const fake = fakeAppServer({
      known: ["thread-3"],
      turn: (turn) => {
        turn.request();
        turn.item("item/completed", { type: "agentMessage", id: "a1", text: STATUS("done") });
        turn.complete("completed");
      },
    });
    const resumed = await new CodexBackend({ spawn: fake.spawn }).runTurn(
      request({ session: "thread-3", newSession: false }),
    );
    expect(resumed.usage).toEqual({
      inputTokens: 600,
      outputTokens: 80,
      cacheReadTokens: 200,
      cacheWriteTokens: 0,
    });
  });

  it("counts nothing for a turn the model never answered, whatever the thread's totals say", async () => {
    // Codex moves the totals without an answer when a turn runs out of context, which it fills.
    const fake = fakeAppServer({
      known: ["thread-3"],
      turn: (turn) => {
        turn.request();
        turn.refuse({ message: "Codex ran out of room.", codexErrorInfo: "contextWindowExceeded" });
      },
    });
    const full = await new CodexBackend({ spawn: fake.spawn }).runTurn(
      request({ session: "thread-3", newSession: false }),
    );
    expect(full.exitReason).toBe("error");
    expect(full.usage).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
    expect(full.transient).toBeUndefined();
  });

  it("counts nothing for a resumed thread's turn the model service turned away, and says it may pass", async () => {
    const overloaded = {
      message: "Selected model is at capacity. Please try a different model.",
      codexErrorInfo: "serverOverloaded",
    };
    // Without the thread's totals reported on resuming, as on the live 0.158.0, and with them.
    for (const noReplay of [true, false]) {
      const fake = fakeAppServer({
        known: ["thread-3"],
        noReplay,
        turn: (turn) => turn.refuse(overloaded),
      });
      const refused = await new CodexBackend({ spawn: fake.spawn }).runTurn(
        request({ session: "thread-3", newSession: false }),
      );
      expect(refused.exitReason).toBe("error");
      expect(refused.error).toBe(overloaded.message);
      expect(refused.usage).toEqual({
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      });
      expect(refused.transient).toBe(true);
    }

    // Refused at the compaction before the turn's first request, as 0.158.0 and 0.162.1 word it.
    const compacting = {
      message: `Error running remote compact task: ${overloaded.message}`,
      codexErrorInfo: "serverOverloaded",
    };
    const compaction = fakeAppServer({
      known: ["thread-3"],
      turn: (turn) => turn.refuse(compacting),
    });
    const notCompacted = await new CodexBackend({ spawn: compaction.spawn }).runTurn(
      request({ session: "thread-3", newSession: false }),
    );
    expect(notCompacted).toMatchObject({ error: compacting.message, transient: true });
    expect(notCompacted.usage.inputTokens + notCompacted.usage.cacheReadTokens).toBe(0);

    // The plan's usage limit is held off until it resets instead, and other failures are final.
    const limited = fakeAppServer({
      turn: (turn) =>
        turn.refuse({
          message: "You've hit your usage limit.",
          codexErrorInfo: "usageLimitExceeded",
        }),
    });
    const stopped = await new CodexBackend({ spawn: limited.spawn }).runTurn(request());
    expect(stopped.error).toMatch(/^usage limit reached/);
    expect(stopped.transient).toBeUndefined();
    expect(stopped.quota?.status).toBe("limited");
    // A gateway's spend limit, as 0.179.0 gives a 429 `usage_limit_reached` with the code
    // `spend_limit_reached`, the service's own words passed on, which 0.177.3 gave as the plan's.
    const spent = fakeAppServer({
      turn: (turn) =>
        turn.refuse({
          message: "Spend limit reached for this workspace.",
          codexErrorInfo: "gatewaySpendLimitExceeded",
        }),
    });
    const held = await new CodexBackend({ spawn: spent.spawn }).runTurn(request());
    expect(held.error).toBe("usage limit reached: Spend limit reached for this workspace.");
    expect(held.transient).toBeUndefined();
    expect(held.quota?.status).toBe("limited");
    const full = fakeAppServer({
      turn: (turn) =>
        turn.refuse({ message: "Codex ran out of room.", codexErrorInfo: "contextWindowExceeded" }),
    });
    expect(
      (await new CodexBackend({ spawn: full.spawn }).runTurn(request())).transient,
    ).toBeUndefined();
  });

  it("fails a thread it cannot resume before any turn, lost or retry, and starts no other", async () => {
    // What codex-cli 0.162.0 answers: an id with no rollout, which a thread that never ran a turn
    // has too; ids saved before, which are no thread's; and a rollout it cannot read.
    const refusals: Array<[string, string]> = [
      ["thread-0", "no rollout found for thread id thread-0"],
      [
        "unstarted",
        "invalid session id: invalid character: expected an optional prefix of `urn:uuid:` followed by [0-9a-fA-F-], found `u` at 1",
      ],
      [
        "pending-1",
        "invalid session id: invalid character: expected an optional prefix of `urn:uuid:` followed by [0-9a-fA-F-], found `p` at 1",
      ],
      [
        "thread-3",
        "failed to read thread: thread-store internal error: failed to read session metadata /tmp/rollout.jsonl: Permission denied (os error 13)",
      ],
    ];
    for (const [session, said] of refusals) {
      const fake = fakeAppServer({ refuseResume: said });
      await expect(
        new CodexBackend({ spawn: fake.spawn }).runTurn(request({ session, newSession: false })),
      ).rejects.toMatchObject({ name: "ResumeError", failure: "lost", message: said });
      expect(fake.received.map((m) => m.method)).toEqual([
        "initialize",
        "initialized",
        "thread/resume",
      ]);
      expect(fake.killed()).toBe(1);
    }

    // A server that ends during the resume may resume the thread next time; so may a warm one.
    const exiting = fakeAppServer({ refuseResume: "exit" });
    await expect(
      new CodexBackend({ spawn: exiting.spawn }).runTurn(
        request({ session: "thread-3", newSession: false }),
      ),
    ).rejects.toMatchObject({ name: "ResumeError", failure: "retry" });
    expect(exiting.received.some((m) => m.method === "thread/start")).toBe(false);
    const warm = fakeAppServer();
    await expect(
      new CodexBackend({ spawn: warm.spawn }).startResident(spec, {
        ...start,
        session: "thread-0",
        newSession: false,
      }),
    ).rejects.toMatchObject({ name: "ResumeError", failure: "lost" });
    expect(warm.received.some((m) => m.method === "thread/start")).toBe(false);

    // A server that ends before it is asked to resume anything did not fail a resume.
    const dead = fakeAppServer({ dieAtStart: true });
    const ended = new CodexBackend({ spawn: dead.spawn }).runTurn(
      request({ session: "thread-3", newSession: false }),
    );
    await expect(ended).rejects.toThrow("codex app-server exited");
    await expect(ended).rejects.not.toBeInstanceOf(ResumeError);
  });

  it("reports a web search when it completes, with what it looked for", async () => {
    const fake = fakeAppServer({
      turn: (turn) => {
        turn.item("item/started", { type: "webSearch", id: "w1", query: "" });
        turn.item("item/completed", {
          type: "webSearch",
          id: "w1",
          query: "",
          action: { type: "openPage", url: "https://arxiv.org/abs/1" },
        });
        turn.item("item/completed", {
          type: "webSearch",
          id: "w2",
          query: "",
          action: { type: "search", queries: ["sssp", "apsp"] },
        });
        turn.item("item/completed", { type: "agentMessage", id: "a1", text: STATUS("read") });
        turn.complete("completed");
      },
    });
    const result = await new CodexBackend({ spawn: fake.spawn }).runTurn(request());
    expect(result.events.filter((e) => e.type === "tool_call")).toEqual([
      { type: "tool_call", name: "WebSearch", input: { url: "https://arxiv.org/abs/1" } },
      { type: "tool_call", name: "WebSearch", input: { query: "sssp · apsp" } },
    ]);
  });

  it("reports an image Codex opened as a Read of its path, once, with the image as its result", async () => {
    const fake = fakeAppServer({
      turn: (turn) => {
        const view = { type: "imageView", id: "call-1", path: "/tmp/images/plot.png" };
        turn.item("item/started", view);
        turn.item("item/completed", view);
        turn.item("item/completed", { type: "agentMessage", id: "a1", text: STATUS("looked") });
        turn.complete("completed");
      },
    });
    const result = await new CodexBackend({ spawn: fake.spawn }).runTurn(request());
    expect(result.events.filter((e) => e.type === "tool_call" || e.type === "tool_result")).toEqual(
      [
        { type: "tool_call", name: "Read", input: { path: "/tmp/images/plot.png" } },
        { type: "tool_result", name: "Read", ok: true, output: "[image]" },
      ],
    );
  });

  it("reports each sub-agent call once, under the name Claude Code gives the same tool", async () => {
    const fake = fakeAppServer({
      turn: (turn) => {
        // A spawn Codex could not make names no thread and fails.
        const spawn = collabCall("c1", "spawnAgent", {
          prompt: "Look into it.",
          receiverThreadIds: [],
        });
        turn.item("item/started", { ...spawn, status: "inProgress" });
        turn.item("item/completed", { ...spawn, status: "failed" });
        turn.item(
          "item/completed",
          // Codex fails a wait on any sub-agent that errored.
          collabCall("c2", "wait", {
            status: "failed",
            receiverThreadIds: ["thread-8", "thread-9"],
            agentsStates: {
              "thread-8": { status: "completed", message: "Found it." },
              "thread-9": { status: "errored", message: null },
            },
          }),
        );
        // Tools Codex 0.165.0 declares but reports only to its analytics, and one it may add.
        turn.item("item/completed", collabCall("c3", "followupTask", { prompt: "And the rest." }));
        turn.item("item/completed", collabCall("c4", "interruptAgent"));
        turn.item("item/completed", collabCall("c5", "listAgents", { receiverThreadIds: [] }));
        turn.item("item/completed", collabCall("c6", "forkAgent"));
        turn.item("item/completed", { type: "agentMessage", id: "a1", text: STATUS("asked") });
        turn.complete("completed");
      },
    });
    const result = await new CodexBackend({ spawn: fake.spawn }).runTurn(request());
    expect(result.events.filter((e) => e.type === "tool_call" || e.type === "tool_result")).toEqual(
      [
        { type: "tool_call", name: "Agent", input: { prompt: "Look into it." } },
        { type: "tool_result", name: "Agent", ok: false },
        { type: "tool_call", name: "wait_agent", input: { targets: ["thread-8", "thread-9"] } },
        {
          type: "tool_result",
          name: "wait_agent",
          ok: false,
          output: "thread-8: completed\nFound it.\nthread-9: errored",
        },
        {
          type: "tool_call",
          name: "SendMessage",
          input: { to: "thread-8", message: "And the rest." },
        },
        { type: "tool_result", name: "SendMessage", ok: true },
        { type: "tool_call", name: "TaskStop", input: { task_id: "thread-8" } },
        { type: "tool_result", name: "TaskStop", ok: true },
        { type: "tool_call", name: "ListAgents", input: {} },
        { type: "tool_result", name: "ListAgents", ok: true },
      ],
    );
  });

  it("reports a sub-agent call as it completes, with what it started with, and none Codex left", async () => {
    const fake = fakeAppServer({
      turn: (turn) => {
        // Codex 0.165.0 starts a v1 spawn and, refusing its agent type, never completes it.
        const refused = collabCall("c1", "spawnAgent", {
          status: "inProgress",
          prompt: "First.",
          receiverThreadIds: [],
        });
        turn.item("item/started", refused);
        const spawn = collabCall("c2", "spawnAgent", { prompt: "Second.", receiverThreadIds: [] });
        turn.item("item/started", { ...spawn, status: "inProgress" });
        turn.item("item/completed", {
          ...spawn,
          receiverThreadIds: ["thread-8"],
          agentsStates: { "thread-8": { status: "pendingInit", message: null } },
        });
        // A wait that timed out names, as it completes, none of the sub-agents it waited on.
        const wait = collabCall("c3", "wait");
        turn.item("item/started", { ...wait, status: "inProgress" });
        turn.item("item/completed", { ...wait, receiverThreadIds: [] });
        turn.item("item/completed", { type: "agentMessage", id: "a1", text: STATUS("waited") });
        turn.complete("completed");
      },
    });
    const result = await new CodexBackend({ spawn: fake.spawn }).runTurn(request());
    expect(result.events.filter((e) => e.type === "tool_call" || e.type === "tool_result")).toEqual(
      [
        { type: "tool_call", name: "Agent", input: { prompt: "Second." } },
        { type: "tool_result", name: "Agent", ok: true, output: "thread-8: pendingInit" },
        { type: "tool_call", name: "wait_agent", input: { targets: ["thread-8"] } },
        { type: "tool_result", name: "wait_agent", ok: true },
      ],
    );
  });

  it("marks failed commands and board calls as failed results", async () => {
    const fake = fakeAppServer({
      turn: (turn) => {
        turn.item("item/completed", {
          type: "commandExecution",
          id: "c1",
          command: "pnpm test",
          status: "failed",
          exitCode: 1,
          aggregatedOutput: `${"x".repeat(5_000)}\n1 test failed`,
        });
        turn.item("item/completed", {
          type: "mcpToolCall",
          id: "m1",
          server: "board",
          tool: "claim_task",
          status: "failed",
          arguments: {},
          error: { message: "held by eng-2" },
        });
        turn.item("item/completed", { type: "fileChange", id: "f1", changes: [] });
        turn.item("item/completed", { type: "agentMessage", id: "a1", text: STATUS("tried") });
        turn.complete("completed");
      },
    });
    const result = await new CodexBackend({ spawn: fake.spawn }).runTurn(request());
    expect(
      result.events.flatMap((e) => (e.type === "tool_result" ? [[e.name, e.ok]] : [])),
    ).toEqual([
      ["Bash", false],
      ["mcp__board__claim_task", false],
      ["Edit", true],
    ]);
    // Long output keeps its end, where the failure is, and the board's refusal is the output.
    const outputs = result.events.flatMap((e) => (e.type === "tool_result" ? [e.output] : []));
    expect(outputs[0]).toMatch(/characters cut …\n[x]*\n1 test failed\n\(exit 1\)$/);
    expect(outputs[0]?.length).toBeLessThan(4_100);
    expect(outputs[1]).toBe("held by eng-2");
    expect(outputs[2]).toBeUndefined();
  });

  it("keeps Codex's sandbox when a runner asks for one, with the clone and the board writable", async () => {
    const fake = fakeAppServer();
    await new CodexBackend({ spawn: fake.spawn, sandbox: "workspace-write" }).runTurn(
      request({ spec: { ...spec, repoDir: "/tmp/home" } }),
    );
    expect(fake.spawned().args).toContain('sandbox_mode="workspace-write"');
    expect(paramsOf(fake.received, "thread/start")).toMatchObject({ sandbox: "workspace-write" });
    expect(paramsOf(fake.received, "turn/start")?.["sandboxPolicy"]).toEqual({
      type: "workspaceWrite",
      writableRoots: ["/tmp/home", "/tmp/board"],
      networkAccess: false,
      excludeTmpdirEnvVar: false,
      excludeSlashTmp: false,
    });
  });

  it("interrupts a turn that runs past its limit", async () => {
    const fake = fakeAppServer({ turn: () => undefined });
    const result = await new CodexBackend({ spawn: fake.spawn }).runTurn(
      request({ limits: { timeoutMs: 20 } }),
    );
    expect(fake.received.map((m) => m.method)).toContain("turn/interrupt");
    expect(result.exitReason).toBe("timeout");
    expect(result.error).toBe("turn exceeded 20 ms");
    expect(fake.killed()).toBe(1);
  });

  it("reports a failed turn with the server's reason", async () => {
    const fake = fakeAppServer({ turn: (turn) => turn.complete("failed", "model refused") });
    const result = await new CodexBackend({ spawn: fake.spawn }).runTurn(request());
    expect(result.exitReason).toBe("error");
    expect(result.error).toBe("model refused");
    expect(result.events.at(-1)).toMatchObject({ type: "turn_completed", exitReason: "error" });
  });

  it("lets a turn complete after an error Codex retries, and fails it on one it does not", async () => {
    const retried = fakeAppServer({
      turn: (turn) => {
        turn.error("stream disconnected before completion", true);
        turn.item("item/completed", { type: "agentMessage", id: "a1", text: STATUS("recovered") });
        turn.complete("completed");
      },
    });
    const recovered = await new CodexBackend({ spawn: retried.spawn }).runTurn(request());
    expect(recovered.exitReason).toBe("completed");
    expect(recovered.events.find((e) => e.type === "error")).toEqual({
      type: "error",
      message: "stream disconnected before completion (retrying)",
    });

    const fatal = fakeAppServer({
      turn: (turn) => {
        turn.error("usage limit reached", false);
        turn.complete("failed");
      },
    });
    const failed = await new CodexBackend({ spawn: fatal.spawn }).runTurn(request());
    expect(failed.exitReason).toBe("error");
    expect(failed.error).toBe("usage limit reached");
    expect(failed.events.filter((e) => e.type === "error")).toHaveLength(1);
  });

  it("says a turn whose stream Codex gave up on may pass, and not one the content filter refused", async () => {
    // As 0.170.0 ended a turn against a stub that cut every body on the way, or answered with the
    // content filter: five retries, each announced, then `other`.
    const cut =
      "stream disconnected before completion: Transport error: network error: error decoding response body";
    const filtered =
      "stream disconnected before completion: Incomplete response returned, reason: content_filter";
    for (const [message, transient] of [
      [cut, true],
      [filtered, undefined],
    ] as const) {
      const fake = fakeAppServer({
        turn: (turn) => {
          for (let retry = 1; retry <= 5; retry += 1) {
            turn.error(`Reconnecting... ${retry}/5`, true);
          }
          turn.refuse({ message, codexErrorInfo: "other", additionalDetails: null });
        },
      });
      const ended = await new CodexBackend({ spawn: fake.spawn }).runTurn(request());
      expect(ended).toMatchObject({ exitReason: "error", error: message });
      expect(ended.transient).toBe(transient);
    }
  });

  it("ends the turn when the server dies mid-turn instead of waiting forever", async () => {
    const fake = fakeAppServer({ turn: (turn) => turn.exit("thread 'main' panicked") });
    const result = await new CodexBackend({ spawn: fake.spawn }).runTurn(
      request({ limits: { timeoutMs: null } }),
    );
    expect(result.exitReason).toBe("error");
    expect(result.error).toBe("codex app-server exited: thread 'main' panicked");
  });

  it("records what the server wrote, one file per turn", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "stellaris-codex-rec-"));
    try {
      const fake = fakeAppServer();
      await new CodexBackend({ spawn: fake.spawn, recordDir: dir }).runTurn(request());
      const files = await readdir(dir);
      expect(files).toHaveLength(1);
      expect(files[0]).toMatch(/^codex-eng-1-.*\.jsonl$/);
      const lines = (await readFile(path.join(dir, files[0] ?? ""), "utf8")).trim().split("\n");
      expect(JSON.parse(lines.at(-1) ?? "{}")).toMatchObject({ method: "turn/completed" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("CodexBackend models", () => {
  it("lists the app server's models across pages, skipping names a CLI would not take", async () => {
    const fake = fakeAppServer();
    vi.stubEnv("STELLARIS_RUNNER_TOKEN", "stl_runner");
    const models = await new CodexBackend({ spawn: fake.spawn })
      .listModels()
      .finally(() => vi.unstubAllEnvs());
    expect(fake.spawned().env).not.toHaveProperty("STELLARIS_RUNNER_TOKEN");
    expect(models).toEqual([
      {
        id: "gpt-6-astra",
        name: "GPT-6-Astra",
        description: "Frontier intelligence.",
        isDefault: true,
        // An effort the board could not name is left out, and the default is one of those listed.
        efforts: [
          { id: "low", description: "Fast." },
          { id: "xhigh", description: "Thorough." },
        ],
        defaultEffort: "xhigh",
      },
      { id: "gpt-6-luna", name: "GPT-6-Luna", description: "", isDefault: false, efforts: [] },
    ]);
    expect(fake.received.map((m) => m.method)).toEqual([
      "initialize",
      "initialized",
      "model/list",
      "model/list",
    ]);
    expect(fake.killed()).toBe(1);
  });
});

describe("CodexBackend resident sessions", () => {
  it("keeps one server and thread across turns until closed", async () => {
    const fake = fakeAppServer();
    const session = await new CodexBackend({ spawn: fake.spawn }).startResident(spec, start);
    expect(session.session).toBe("thread-7");

    const first = await session.runTurn("hello");
    const second = await session.runTurn("again");
    expect(first.status?.summary).toBe("answered turn 1");
    expect(second.status?.summary).toBe("answered turn 2");
    // The thread's totals keep growing; each turn counts only its own requests.
    expect(second.usage).toEqual(first.usage);
    expect(second.usage.outputTokens).toBe(80);
    expect(fake.received.filter((m) => m.method === "thread/start")).toHaveLength(1);
    expect(fake.killed()).toBe(0);

    await session.close();
    expect(fake.killed()).toBe(1);
    await expect(session.runTurn("late")).rejects.toThrow(/ended/);
  });

  it("counts a sub-agent an earlier turn started by what it grew during this one", async () => {
    const fake = fakeAppServer({
      turn: (turn) => {
        if (turn.turns === 1) turn.spawn("thread-8");
        turn.subAgent(STATUS("child"));
        ordinaryTurn(turn);
      },
    });
    const session = await new CodexBackend({ spawn: fake.spawn }).startResident(spec, start);
    const first = await session.runTurn("hello");
    const second = await session.runTurn("again");
    expect(first.usage).toEqual(PARENT_AND_CHILD);
    // The sub-agent's totals doubled; its second request is the turn's.
    expect(second.usage).toEqual(PARENT_AND_CHILD);
    await session.close();
  });

  it("counts a sub-agent's requests between two turns in the next, and only there", async () => {
    // A sub-agent the first turn spawned keeps working after that turn, on its own thread.
    let first: TurnContext | undefined;
    const fake = fakeAppServer({
      turn: (turn) => {
        if (turn.turns === 1) {
          first = turn;
          turn.spawn("thread-8");
        }
        ordinaryTurn(turn);
      },
    });
    const session = await new CodexBackend({ spawn: fake.spawn }).startResident(spec, start);
    const own = { inputTokens: 600, outputTokens: 80, cacheReadTokens: 200, cacheWriteTokens: 0 };
    expect((await session.runTurn("hello")).usage).toEqual(own);
    first?.subAgent(STATUS("child"));
    await new Promise((resolve) => setImmediate(resolve));
    const second = await session.runTurn("again");
    expect(second.usage).toEqual(PARENT_AND_CHILD);
    expect(second.status?.summary).toBe("answered turn 2");
    expect((await session.runTurn("once more")).usage).toEqual(own);
    await session.close();
  });
});

/** A turn that starts a long command and waits: whatever ends it comes from the test. */
function longCommand(turn: TurnContext): void {
  turn.item("item/started", {
    type: "commandExecution",
    id: "c1",
    command: "make",
    status: "inProgress",
  });
}

describe("steering and stopping a Codex turn", () => {
  const steer = { id: "0f8b2c55-6b1e-4d6a-9f3e-2a7c1d9e4b10", text: "Also add a test." };

  it("sends a steer to the running turn and reports it when it arrives as a user message", async () => {
    const fake = fakeAppServer({
      turn: longCommand,
      steered: (params, turn) => {
        turn.item("item/completed", {
          type: "commandExecution",
          id: "c1",
          command: "make",
          status: "completed",
          exitCode: 0,
        });
        const message = {
          type: "userMessage",
          id: "u2",
          clientId: params["clientUserMessageId"],
          content: [],
        };
        turn.item("item/started", message);
        turn.item("item/completed", message);
        turn.item("item/completed", {
          type: "agentMessage",
          id: "a1",
          text: STATUS("built, with a test"),
        });
        turn.complete("completed");
      },
    });
    const control = new TurnControl();
    const events: AgentEvent[] = [];
    const running = new CodexBackend({ spawn: fake.spawn }).runTurn(
      request(),
      (event) => events.push(event),
      control,
    );
    await vi.waitFor(() => expect(fake.received.some((m) => m.method === "turn/start")).toBe(true));
    await vi.waitFor(async () => expect(await control.steer(steer)).toBe(true));
    const result = await running;

    expect(paramsOf(fake.received, "turn/steer")).toEqual({
      threadId: "thread-7",
      input: [{ type: "text", text: steer.text, text_elements: [] }],
      expectedTurnId: "turn-1",
      clientUserMessageId: steer.id,
    });
    expect(result.exitReason).toBe("completed");
    expect(result.status?.summary).toBe("built, with a test");
    expect(events.filter((event) => event.type === "steered")).toEqual([
      { type: "steered", steer: steer.id },
    ]);
    expect(await control.steer({ ...steer, id: "1f8b2c55-6b1e-4d6a-9f3e-2a7c1d9e4b10" })).toBe(
      false,
    );
  });

  it("reports a steer the app server refuses as not taken", async () => {
    const finishing = Promise.withResolvers<void>();
    const fake = fakeAppServer({
      refuseSteers: true,
      turn: (turn) => {
        longCommand(turn);
        void finishing.promise.then(() => {
          turn.item("item/completed", { type: "agentMessage", id: "a1", text: STATUS("built") });
          turn.complete("completed");
          return undefined;
        });
      },
    });
    const control = new TurnControl();
    const events: AgentEvent[] = [];
    const running = new CodexBackend({ spawn: fake.spawn }).runTurn(
      request(),
      (event) => events.push(event),
      control,
    );
    await vi.waitFor(() => expect(fake.received.some((m) => m.method === "turn/start")).toBe(true));
    // Once the turn is attached, the steer reaches the server, which refuses it.
    await vi.waitFor(async () => {
      expect(await control.steer(steer)).toBe(false);
      expect(fake.received.some((m) => m.method === "turn/steer")).toBe(true);
    });
    finishing.resolve();
    const result = await running;
    expect(result.exitReason).toBe("completed");
    expect(events.some((event) => event.type === "steered")).toBe(false);
  });

  it("stops a running turn with turn/interrupt and reports it stopped", async () => {
    const fake = fakeAppServer({ turn: longCommand });
    const control = new TurnControl();
    const running = new CodexBackend({ spawn: fake.spawn }).runTurn(request(), undefined, control);
    await vi.waitFor(() => expect(fake.received.some((m) => m.method === "turn/start")).toBe(true));
    // Asked before the turn's id is known, the stop waits for it and interrupts then.
    control.stop();
    await vi.waitFor(() =>
      expect(fake.received.some((m) => m.method === "turn/interrupt")).toBe(true),
    );
    const result = await running;
    expect(result.exitReason).toBe("stopped");
    expect(result.error).toBeUndefined();
    expect(result.events.at(-1)).toMatchObject({ type: "turn_completed", exitReason: "stopped" });
  });
});

/**
 * The codes codex-cli 0.162.1 and 0.170.0 end a turn with. The first five rows are what 0.162.1's
 * app server sent when a stub model service answered so, and the sixth what 0.170.0's sent for a
 * 503 or a failed stream with the code `policy_capacity_unavailable`; the rest are from their
 * error enums.
 */
describe("isTransient", () => {
  it.each([
    ["a 503 or a failed stream saying the server is overloaded", "serverOverloaded", true],
    ["a 500 after its stream retries", "internalServerError", true],
    ["a 429 rate limit", { responseTooManyFailedAttempts: { httpStatusCode: 429 } }, true],
    ["the plan's usage limit", "usageLimitExceeded", false],
    ["a gateway's spend limit, from 0.178.0", "gatewaySpendLimitExceeded", false],
    ["a rate limit Codex gave up on", "rateLimitExceeded", true],
    [
      "a 503 or a failed stream saying policy-restricted capacity is unavailable",
      "policyCapacityUnavailable",
      true,
    ],
    ["flex capacity", "flexUnavailable", true],
    ["a 502 on the stream", { responseStreamConnectionFailed: { httpStatusCode: 502 } }, true],
    ["a dropped stream", { responseStreamDisconnected: {} }, true],
    ["a 401", { httpConnectionFailed: { httpStatusCode: 401 } }, false],
    ["a 400", { responseTooManyFailedAttempts: { httpStatusCode: 400 } }, false],
    ["the context window", "contextWindowExceeded", false],
    ["a policy", "cyberPolicy", false],
    ["the workspace's inference hook refusing the request", "inferenceHookDenied", false],
    ["a sign-in", "unauthorized", false],
    ["a bad request", "badRequest", false],
    ["anything else", "other", false],
    ["no code", undefined, false],
  ])("%s", (_case, codexErrorInfo, transient) => {
    expect(isTransient({ message: "failed", codexErrorInfo })).toBe(transient);
  });

  /**
   * An `httpConnectionFailed` with no status, told apart by its words. The first and third are what
   * 0.165.0 and 0.170.0 sent for a provider at a closed port, with unbounded connection retries
   * off, and 0.170.0 for a failed stream with the code `access_program_not_enabled`; the second is
   * a compaction's prefix, and the last Codex's words for a refusal with no message.
   */
  it.each([
    ["a request with no answer", "Connection failed: error sending request", true],
    [
      "a compaction's request with no answer",
      "Error running remote compact task: Connection failed: error sending request",
      true,
    ],
    ["an access-program refusal in the stream", "stub access_program_not_enabled", false],
    [
      "an access-program refusal in Codex's words",
      "The requested access program is not enabled.",
      false,
    ],
  ])("no status: %s", (_case, message, transient) => {
    const codexErrorInfo = { httpConnectionFailed: { httpStatusCode: null } };
    expect(isTransient({ message, codexErrorInfo })).toBe(transient);
  });

  /**
   * An `other`, told apart by its words. All but the compaction's are what 0.170.0 sent, after its
   * own retries, for a stub that failed every request so, and 0.165.0 the same; 0.165.0 alone sent
   * the last two true rows, for failed streams with the codes `policy_capacity_unavailable` and
   * `content_policy_violation`, which it does not parse. The compaction's prefix is the one Codex
   * puts on a compaction's failures.
   */
  it.each([
    [
      "a body cut on the way",
      "stream disconnected before completion: Transport error: network error: error decoding response body",
      true,
    ],
    [
      "a socket closed with no answer",
      "stream disconnected before completion: error sending request",
      true,
    ],
    [
      "a stream that ended with no completion",
      "stream disconnected before completion: stream closed before response.completed",
      true,
    ],
    [
      "a stream gone silent",
      "stream disconnected before completion: idle timeout waiting for SSE",
      true,
    ],
    [
      "a failed stream with a code Codex does not know",
      "stream disconnected before completion: stub server_error",
      true,
    ],
    [
      "a compaction's stream given up on",
      "Error running remote compact task: stream disconnected before completion: error sending request",
      true,
    ],
    [
      "a capacity failure in the stream that 0.165.0 does not parse",
      "stream disconnected before completion: stub policy_capacity_unavailable",
      true,
    ],
    [
      "a refusal in the stream that 0.165.0 does not parse",
      "stream disconnected before completion: stub content_policy_violation",
      true,
    ],
    [
      "the content filter",
      "stream disconnected before completion: Incomplete response returned, reason: content_filter",
      false,
    ],
    ["a content-policy refusal in the stream", "stub content_policy_violation", false],
    [
      "a 400",
      '{"error":{"code":"invalid_request_error","message":"stub invalid_request_error","type":"stub"}}',
      false,
    ],
  ])("other: %s", (_case, message, transient) => {
    expect(isTransient({ message, codexErrorInfo: "other" })).toBe(transient);
  });
});
