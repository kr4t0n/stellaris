import { fork } from "node:child_process";
import { once } from "node:events";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import {
  ResumeError,
  TransientError,
  TurnControl,
  type TurnRequest,
  type TurnResult,
} from "@stellaris/runner-core";
import { RUNNER_TOKEN_ENV, type AgentEvent } from "@stellaris/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { splitRules } from "./session.js";
import { closedUrl, startStubBoard, type StubBoard } from "./testing/board.js";
import type { Failure, Line } from "./testing/fake-sdk.js";
import {
  CHILD,
  parseLine,
  record,
  reports,
  says,
  society,
  STATUS,
  stepsOf,
  TASK,
  tokens,
  type Society,
} from "./testing/harness.js";

let board: StubBoard;
let place: Society;

beforeEach(async () => {
  board = await startStubBoard("turn-token");
  place = await society(board);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await place.close();
  await board.close();
});

const call = (id: string, name: string, status: string, more: object = {}): Line => ({
  k: "msg",
  v: { type: "tool_call", call_id: id, name, status, ...more },
});

const grokSpec = async (more: Partial<TurnRequest["spec"]>): Promise<TurnRequest["spec"]> => ({
  ...(await place.request()).spec,
  ...more,
});

/** A board call's own fields, and how the SDK reports one that ended. */
const boardCall = (toolName: string): object => ({
  args: { providerIdentifier: "board", toolName, args: { task_id: TASK } },
});

const answer = (isError: boolean, text: string): object => ({
  result: { status: "success", value: { content: [{ text: { text } }], isError } },
});

/** A model request of the session's own thread that ended. */
const modelCall = (input: number): Line => ({
  k: "delta",
  v: { type: "model-call-completed", usage: tokens(input, 5, 900) },
});

/** A call that starts a sub-agent, naming its model or none. */
const task = (id: string, model?: string): Line =>
  call(id, "task", "running", { args: { prompt: "Look.", ...(model && { model }) } });

/** A turn against the stub board as it is set, or what it failed with. */
const againstBoard = async (): Promise<unknown> => {
  const backend = await place.backend({ lines: reports() }, { boardCheckMs: 200 });
  return backend.runTurn(await place.request()).catch((error: unknown) => error);
};

/** How many prompts were sent. */
const prompts = async (): Promise<number> =>
  (await place.calls()).filter(({ call: name }) => name === "send").length;

/** A prompt whose command runs while the rest plays. */
const steered = (...lines: Line[]): Line[] => [
  { k: "run" },
  call("1", "shell", "running", { args: { command: "make" } }),
  ...lines,
];

/** Runs a turn and calls `act` once its first tool call shows. */
const during = async (
  lines: Line[],
  act: (control: TurnControl) => unknown,
  options: { stopGraceMs?: number; timeoutMs?: number } = {},
) => {
  const backend = await place.backend({ lines }, { stopGraceMs: options.stopGraceMs });
  const control = new TurnControl();
  const request = await place.request({ limits: { timeoutMs: options.timeoutMs ?? null } });
  return backend.runTurn(
    request,
    (event) => {
      if (event.type === "tool_call") void act(control);
    },
    control,
  );
};

/** A turn whose prompt ended with this error. */
const failed = async (error: object, model?: string): Promise<unknown> => {
  const backend = await place.backend(
    { lines: [{ k: "run" }, { k: "result", v: { status: "error", error } }] },
    { now: () => new Date("2026-12-30T12:00:00.000Z") },
  );
  return backend.runTurn(await place.request({ spec: await grokSpec({ model }) }));
};

/** A turn on `model` whose sub-agent runs on another, and which goes on if that one may. */
const delegating = async (model: string, subagent: string): Promise<TurnResult> => {
  const [run, ...rest] = reports();
  const backend = await place.backend({
    lines: [...(run === undefined ? [] : [run]), task("1", subagent), ...rest],
  });
  return backend.runTurn(await place.request({ spec: await grokSpec({ model }) }));
};

describe("a turn", () => {
  it("runs one prompt in a process of its own and reports what it said, used, and cost", async () => {
    const backend = await place.backend({ lines: reports(), usage: [record(100, 12, 60, 25)] });
    const seen: AgentEvent[] = [];
    const result = await backend.runTurn(await place.request(), (event) => seen.push(event));

    expect(result).toMatchObject({
      exitReason: "completed",
      status: STATUS,
      session: "agent-00000000-0000-4000-8000-000000000001",
      model: "grok-4.7",
      // The record's, which holds more than the prompt's own 100 and 10, its input uncached.
      usage: { inputTokens: 100, outputTokens: 12, cacheReadTokens: 60, cacheWriteTokens: 0 },
      costUsd: 0.25,
      sessionUsage: { inputTokens: 100, outputTokens: 12, cacheReadTokens: 60 },
      sessionCostUsd: 0.25,
    });
    expect(result.events).toEqual(seen);
    expect(seen.map((event) => event.type)).toEqual(["turn_started", "text", "turn_completed"]);
    const [created, sent, ...rest] = await place.calls();
    expect(created).toMatchObject({
      call: "create",
      id: "agent-00000000-0000-4000-8000-000000000001",
      model: { id: "grok-4.7", params: [{ id: "context", value: "256k" }, { id: "fast" }] },
      mcpServers: {
        board: { type: "http", url: board.url, headers: { Authorization: "Bearer turn-token" } },
      },
      local: { cwd: place.cwd, loadParentRules: false, settingSources: ["project", "user"] },
    });
    expect(sent).toMatchObject({ call: "send", text: "Do the work.", outputSchema: {} });
    expect(rest.map(({ call: name }) => name)).toEqual(["getUsage", "dispose", "store-dispose"]);
  });

  it("gives the SDK a home folder of its own, and the commands it runs the account's", async () => {
    vi.stubEnv("CURSOR_CONFIG_DIR", "/etc/cursor");
    const homeDir = path.join(place.dir, "own");
    const backend = await place.backend({ lines: reports() }, { homeDir });
    await backend.runTurn(await place.request());
    const [created] = await place.calls();
    expect(created).toMatchObject({
      home: homeDir,
      env: { HOME: place.account, CURSOR_CONFIG_DIR: path.join(homeDir, ".cursor") },
    });
    const settings = await readFile(path.join(homeDir, ".cursor", "cli-config.json"), "utf8");
    expect(JSON.parse(settings)).toEqual({
      attribution: { attributeCommitsToAgent: false, attributePRsToAgent: false },
    });
  });

  it("keeps the runner's token out of the process, and the turn's off its command line and environment", async () => {
    vi.stubEnv(RUNNER_TOKEN_ENV, "runner-secret");
    vi.stubEnv("CLAUDECODE", "1");
    vi.stubEnv("CLAUDE_CODE_ENTRYPOINT", "cli");
    vi.stubEnv("KEPT_FOR_COMMANDS", "yes");
    const backend = await place.backend({ lines: reports() });
    await backend.runTurn(await place.request());
    const [created] = await place.calls();
    expect(created?.["env"]).toMatchObject({ KEPT_FOR_COMMANDS: "yes", HUSKY: "0" });
    const names = Object.keys(created?.["env"] ?? {});
    expect(names.filter((name) => /^CLAUDE|TOKEN$|^NODE_CHANNEL/.test(name))).toEqual([]);
    const held = JSON.stringify([created?.["env"], created?.["argv"]]);
    expect(held).not.toContain("runner-secret");
    expect(held).not.toContain("turn-token");
  });

  it("shows each tool call and how it ended, a refused board call that the SDK calls a success as failed", async () => {
    const shell = { args: { command: "make" } };
    const backend = await place.backend({
      lines: [
        { k: "run" },
        call("1", "mcp", "running", boardCall("claim_task")),
        call("2", "mcp", "running", boardCall("advance_task")),
        call("2", "mcp", "completed", { ...boardCall("advance_task"), ...answer(true, "No.") }),
        call("1", "mcp", "completed", { ...boardCall("claim_task"), ...answer(false, "Held.") }),
        call("3", "shell", "running", shell),
        call("3", "shell", "completed", {
          ...shell,
          result: { status: "success", value: { exitCode: 2, stdout: "a", stderr: "b" } },
        }),
        call("4", "read", "running", { args: { path: "x" } }),
        call("4", "read", "error", {
          args: { path: "x" },
          result: { status: "error", error: "no such file" },
        }),
        ...reports().slice(1),
      ],
    });
    const { events } = await backend.runTurn(await place.request());
    expect(stepsOf(events)).toEqual([
      ["call", "mcp__board__claim_task", { task_id: TASK }],
      ["call", "mcp__board__advance_task", { task_id: TASK }],
      ["result", "mcp__board__advance_task", false, "No."],
      ["result", "mcp__board__claim_task", true, "Held."],
      ["call", "Bash", { command: "make" }],
      ["result", "Bash", false, "a\nb"],
      ["call", "Read", { path: "x" }],
      ["result", "Read", false, "no such file"],
    ]);
  });

  it("reports the last model request's whole input as the context, never a sum", async () => {
    const backend = await place.backend({
      lines: [{ k: "run" }, modelCall(1_000), modelCall(1_200), ...reports().slice(1)],
    });
    expect((await backend.runTurn(await place.request())).contextTokens).toBe(1_200);
  });

  it("records what the SDK reported in the form these tests replay", async () => {
    const recordDir = path.join(place.dir, "recorded");
    const lines = [...steered(modelCall(1_000)), ...reports().slice(1)];
    const played = await (
      await place.backend({ lines }, { recordDir })
    ).runTurn(await place.request());
    const [file = ""] = await readdir(recordDir);
    expect(file).toMatch(/^grok-eng-1-.*\.jsonl$/);
    const text = await readFile(path.join(recordDir, file), "utf8");
    expect(text).not.toContain("turn-token");
    const again = await place.backend({ lines: text.trim().split("\n").map(parseLine) });
    const replayed = await again.runTurn(
      await place.request({ session: "agent-00000000-0000-4000-8000-000000000002" }),
    );
    expect(replayed.events.slice(1)).toEqual(played.events.slice(1));
    expect(replayed).toMatchObject({ status: STATUS, contextTokens: 1_000 });
  });

  it("asks a turn that ended without its status object once more, and no further", async () => {
    const broken: Line[] = [
      { k: "run" },
      {
        k: "result",
        v: {
          status: "error",
          result: "All done.",
          error: { message: "not JSON", code: "structured_output_not_json" },
        },
      },
    ];
    const backend = await place.backend({ lines: [...broken, ...reports()] });
    const result = await backend.runTurn(await place.request());
    expect(result).toMatchObject({ exitReason: "completed", status: STATUS });
    const sends = (await place.calls()).filter(({ call: name }) => name === "send");
    expect(sends.map(({ text }) => String(text).split(".")[0])).toEqual([
      "Do the work",
      "Your last message held no valid status object",
    ]);

    const never = await place.backend({ lines: [...broken, ...broken, ...reports()] });
    const second = await never.runTurn(
      await place.request({ session: "agent-00000000-0000-4000-8000-000000000002" }),
    );
    expect(second).toMatchObject({
      exitReason: "completed",
      status: null,
      error: "the turn ended without a parsable status object",
    });
  });

  it.each(["composer-2.5", "gemini-4-neon", "gpt-6.2-sol", "default"])(
    "asks %s for the status object in the prompt, and sends it no schema",
    async (model) => {
      const backend = await place.backend({ lines: says(JSON.stringify(STATUS)) });
      const result = await backend.runTurn(
        await place.request({ spec: await grokSpec({ model }) }),
      );
      expect(result).toMatchObject({ exitReason: "completed", status: STATUS });
      const sent = (await place.calls())[1];
      expect(sent).not.toHaveProperty("outputSchema");
      expect(sent?.["text"]).toMatch(
        /^Do the work\.\n\nYour turn's last message is the status object/,
      );
      expect(sent?.["text"]).toContain('"needsUserDecision"');
    },
  );

  it.each([
    ["grok-4.7", "low", { context: "256k", fast: "false", reasoning_effort: "low" }],
    ["grok-4.6", "high", { fast: "false", effort: "high" }],
    ["grok-4.5", "high", { fast: "false", effort: "high" }],
    ["composer-2.5", undefined, { fast: "false" }],
    ["gemini-4-neon", "high", { context: "300k", reasoning_effort: "high" }],
    ["gemini-4-neon", undefined, { context: "300k" }],
    ["gpt-6.2-sol", "max", { context: "272k", fast: "false", reasoning: "max" }],
    ["muse-spark-1.3", "minimal", { context: "300k", effort: "minimal" }],
    ["aws-bedrock-ergo-1-0", undefined, { context: "300k" }],
    ["gemini-3.1-pro", undefined, {}],
    ["auto-smart", undefined, {}],
  ])(
    "runs %s at effort %s with its smaller context, never fast, as its own parameters name them",
    async (model, effort, params) => {
      const backend = await place.backend({ lines: reports() });
      const spec = await grokSpec({ model, effort });
      expect(await backend.runTurn(await place.request({ spec }))).toMatchObject({ model });
      const [created] = await place.calls();
      const sent = Object.entries(params).map(([id, value]) => ({ id, value }));
      expect(created?.["model"]).toEqual({ id: model, params: sent });
    },
  );

  it("takes the smaller context by its size, whatever order the service lists them in", async () => {
    const context = {
      id: "context",
      values: [{ value: "1m" }, { value: "300k" }, { value: "2m" }],
    };
    const models = [{ id: "new-model", displayName: "New", parameters: [context] }];
    const backend = await place.backend({ lines: reports(), models });
    await backend.runTurn(await place.request({ spec: await grokSpec({ model: "new-model" }) }));
    expect((await place.calls())[0]?.["model"]).toEqual({
      id: "new-model",
      params: [{ id: "context", value: "300k" }],
    });
  });

  it("refuses a model the account doesn't list, and an effort the model doesn't take, before any session", async () => {
    const backend = await place.backend({ lines: [] });
    const run = async (more: Partial<TurnRequest["spec"]>): Promise<unknown> =>
      backend.runTurn(await place.request({ spec: await grokSpec(more) }));
    await expect(run({ model: "gpt-9" })).rejects.toThrow(
      "gpt-9 is not a model Grok Build lists for the runner's account",
    );
    await expect(run({ model: "composer-2.5", effort: "high" })).rejects.toThrow(
      "composer-2.5 takes no reasoning effort",
    );
    expect(await place.calls()).toEqual([]);
    expect(await readdir(place.stateDir)).toEqual([]);
  });

  it("reads the model list once an hour, and sooner for a model it doesn't name", async () => {
    let now = Date.parse("2026-12-30T12:00:00.000Z");
    const backend = await place.backend({ lines: reports() }, { now: () => new Date(now) });
    const run = async (model: string, at: number): Promise<number> => {
      const session = `agent-00000000-0000-4000-8000-0000000000${at}`;
      const request = await place.request({ session, spec: await grokSpec({ model }) });
      await backend.runTurn(request).catch(() => undefined);
      return place.listings();
    };
    expect(await run("grok-4.7", 11)).toBe(1);
    expect(await run("gemini-4-neon", 12)).toBe(1);
    expect(await run("gpt-9", 13)).toBe(2);
    now += 59 * 60_000;
    expect(await run("grok-4.7", 14)).toBe(2);
    now += 60_000;
    expect(await run("grok-4.7", 15)).toBe(3);
  });

  it("opens no session while the service won't list its models, and gives up none it has", async () => {
    await (await place.backend({ lines: reports() })).runTurn(await place.request());
    const before = (await place.calls()).length;
    const resume = async (listing: Failure): Promise<unknown> => {
      const backend = await place.backend({ lines: reports(), listing });
      return backend
        .runTurn(await place.request({ newSession: false }))
        .catch((error: unknown) => error);
    };
    expect(await resume({ code: "unavailable", msg: "away" })).toBeInstanceOf(TransientError);
    const refused = await resume({ msg: "no" });
    expect(refused).not.toBeInstanceOf(ResumeError);
    expect(refused).toMatchObject({ message: "no" });
    expect(await place.calls()).toHaveLength(before);
    const again = await place.backend({ lines: reports() });
    const resumed = await again.runTurn(await place.request({ newSession: false }));
    expect(resumed).toMatchObject({ exitReason: "completed" });
  });

  it("lets a sub-agent run on Grok 4.5 by the name the tool that starts one has for it", async () => {
    const [, ...rest] = reports();
    const lines: Line[] = [{ k: "run" }, task("1", "cursor-grok-4.5-high-fast"), ...rest];
    const result = await (await place.backend({ lines })).runTurn(await place.request());
    expect(result).toMatchObject({ exitReason: "completed", status: STATUS });
  });

  it("stops the turn when a sub-agent starts on a model neither its own nor an included one", async () => {
    const backend = await place.backend({
      lines: [
        { k: "run" },
        task("1"),
        task("2", "composer-2.5"),
        task("3", "grok-4.6-high"),
        task("4", "gpt-6.2-sol-high"),
        { k: "msg", v: { type: "status", status: "CANCELLED" } },
        { k: "result", v: { status: "cancelled" } },
      ],
    });
    const result = await backend.runTurn(await place.request());
    expect(result).toMatchObject({
      exitReason: "error",
      error:
        "the turn was stopped since it started a sub-agent on gpt-6.2-sol-high: sub-agents run only on the turn's own model or on one of grok-4.7, grok-4.6, grok-4.5, and composer-2.5",
    });
    expect((await place.calls()).filter(({ call: name }) => name === "cancel")).toHaveLength(1);
  });

  it.each([
    ["gemini-4-neon", "gemini-4-neon", "completed"],
    ["gemini-4-neon", "gemini-4-neon-high", "completed"],
    ["gemini-4-neon", "cursor-grok-4.5-high", "completed"],
    ["gemini-4-neon", "gemini-4-argon-high", "error"],
    ["gemini-4-neon", "gpt-6.2-sol", "error"],
    // Another model whose name begins with the turn's own.
    ["gpt-5.4", "gpt-5.4-high", "completed"],
    ["gpt-5.4", "gpt-5.4-mini-high", "error"],
    ["gpt-5.4", "gpt-5.4-mini", "error"],
    ["grok-4.7", "gemini-4-neon-high", "error"],
  ])("on %s, a sub-agent on %s leaves the turn %s", async (model, subagent, exitReason) => {
    expect(await delegating(model, subagent)).toMatchObject({ exitReason });
  });
});

describe("a session", () => {
  const later = { newSession: false, instructions: "You are eng-1, and changed." };

  it("resumes in a new process from the same store and rules file, which stays as it began", async () => {
    const first = await place.backend({ lines: reports() });
    const { session = "" } = await first.runTurn(await place.request());
    const began = await readFile(place.rules(session), "utf8");
    expect(began).toMatch(/^You are eng-1\.\n\n## Sub-agents\n/);
    expect(began).toContain(
      "only on the model you run on or on one of grok-4.7, grok-4.6, grok-4.5, and composer-2.5,",
    );

    const second = await place.backend({ lines: reports() });
    await second.runTurn(await place.request(later));
    expect(await readFile(place.rules(session), "utf8")).toBe(began);

    const calls = await place.calls();
    const [created, resumed] = calls.filter(({ local, id }) => local && id);
    expect([created?.call, resumed?.call]).toEqual(["create", "resume"]);
    expect(resumed?.["local"]).toEqual(created?.["local"]);
    expect(created?.["local"]).toMatchObject({ dirs: [path.dirname(place.rules(session))] });
    // The first prompt after a resume ends a run that a killed process left open.
    expect(calls.filter(({ call: name }) => name === "send").map(({ local }) => local)).toEqual([
      undefined,
      { force: true },
    ]);
  });

  it("keeps what one rules file can't hold in further ones, though the first prompt was refused", async () => {
    const instructions = Array.from({ length: 9_000 }, (_, at) => `Rule ${at}: à la carte.`);
    const refused = { status: "error", error: { code: "resource_exhausted", message: "Error" } };
    const first = await place.backend({ lines: [{ k: "run" }, { k: "result", v: refused }] });
    const request = await place.request({ instructions: instructions.join("\n") });
    expect(await first.runTurn(request)).toMatchObject({ exitReason: "error" });
    await (await place.backend({ lines: reports() })).runTurn(await place.request(later));

    const calls = await place.calls();
    const [created, resumed] = calls.filter(({ local, id }) => local && id);
    const began = path.dirname(place.rules(request.session));
    expect(created?.["local"]).toMatchObject({ dirs: [began, `${began}-2`, `${began}-3`] });
    expect(resumed?.["local"]).toEqual(created?.["local"]);
    const files = await Promise.all(
      [began, `${began}-2`, `${began}-3`].map((folder) => readFile(path.join(folder, "AGENTS.md"))),
    );
    expect(files.every(({ length }) => length <= 102_400)).toBe(true);
    const held = files.map((file) => file.toString("utf8"));
    expect(
      held.slice(1).every((file) => file.startsWith("# Your instructions, continued\n\nRule")),
    ).toBe(true);
    expect(
      held.flatMap((file) => file.split("\n")).filter((line) => line.startsWith("Rule")),
    ).toEqual(instructions);
    const sent = calls.filter(({ call: name }) => name === "send").map(({ text }) => text);
    expect(sent).toEqual(["Do the work.", "Do the work."]);
  });

  it("cuts a line no rules file can hold between two characters", () => {
    const files = splitRules(`x${"à".repeat(120_000)}`);
    expect(files.map((file) => Buffer.byteLength(file) <= 102_400)).toEqual([true, true, true]);
    expect(files.join("").replaceAll("# Your instructions, continued\n\n", "")).toBe(
      `x${"à".repeat(120_000)}`,
    );
  });

  it("fails as lost when nothing is kept of it, or the SDK doesn't know it", async () => {
    const lost = async (request: Partial<TurnRequest>): Promise<unknown> => {
      const backend = await place.backend({ lines: reports() });
      return backend.runTurn(await place.request({ ...later, ...request })).then(
        () => "ran",
        (error: unknown) => (error instanceof ResumeError ? error.failure : error),
      );
    };
    expect(await lost({})).toBe("lost");
    expect(await lost({ session: "pending-1" })).toBe("lost");
    await (await place.backend({ lines: reports() })).runTurn(await place.request());
    expect(await lost({ spec: await grokSpec({ cwd: place.dir }) })).toBe("lost");
    expect(await lost({})).toBe("ran");
  });

  it("tries a resume again that the SDK refused for its own reason, and drops nothing for a sign-in", async () => {
    await (await place.backend({ lines: reports() })).runTurn(await place.request());
    const resume = async (failure: Failure): Promise<unknown> => {
      const backend = await place.backend({ lines: [{ k: "threw", v: failure }] });
      return backend.runTurn(await place.request(later)).catch((error: unknown) => error);
    };
    expect(await resume({ code: "agent_busy", msg: "busy" })).toMatchObject({ failure: "retry" });
    const signIn = await resume({ code: "unauthenticated", msg: "Invalid User API Key" });
    expect(signIn).not.toBeInstanceOf(ResumeError);
    expect(signIn).toMatchObject({
      message: "Not logged in to Grok Build: Invalid User API Key",
    });
    expect(await resume({ code: "unavailable", msg: "away" })).toBeInstanceOf(TransientError);
    const locked = await resume({ code: "ERR_SQLITE_ERROR", msg: "locked", errcode: 5 });
    expect(locked).not.toBeInstanceOf(ResumeError);
    expect(locked).toMatchObject({ message: "locked" });
    const refused = await resume({ code: "unknown", status: 403, msg: "[unknown] {}" });
    expect(refused).not.toBeInstanceOf(ResumeError);
    expect(refused).not.toBeInstanceOf(TransientError);
    expect(refused).toMatchObject({ message: "HTTP 403: [unknown] {}" });
  });

  /** A turn whose session opens and whose prompt the SDK refuses. */
  async function refusedPrompt(
    failure: Failure,
    more: Partial<TurnRequest> = later,
  ): Promise<TurnResult> {
    const backend = await place.backend({ lines: [{ k: "open" }, { k: "threw", v: failure }] });
    return backend.runTurn(await place.request(more));
  }

  it("tries a resume again whose store the SDK can't read once it is sent the prompt, and keeps one the machine held up", async () => {
    const missing = { name: "UnknownAgentError", msg: "Corrupt local agent checkpoint" };
    // Nothing is saved yet to resume, so there is nothing to give up.
    expect((await refusedPrompt(missing, {})).resumeFailed).toBeUndefined();
    for (const failure of [missing, { ...missing, errcode: 11 }, { ...missing, errcode: 26 }]) {
      expect(await refusedPrompt(failure)).toMatchObject({
        exitReason: "error",
        error: missing.msg,
        resumeFailed: "retry",
      });
    }
    // SQLITE_BUSY, its extended SQLITE_BUSY_RECOVERY, SQLITE_READONLY, and SQLITE_FULL.
    for (const errcode of [5, 261, 8, 13]) {
      const held = await refusedPrompt({ ...missing, errcode });
      expect(held).toMatchObject({ exitReason: "error", error: missing.msg });
      expect(held.resumeFailed).toBeUndefined();
    }
    const signIn = await refusedPrompt({ code: "unauthenticated", msg: "Invalid User API Key" });
    expect(signIn.resumeFailed).toBeUndefined();
  });

  it("gives up no session that has run a prompt since it was resumed", async () => {
    await (await place.backend({ lines: reports() })).runTurn(await place.request());
    const threw: Line = { k: "threw", v: { name: "UnknownAgentError", msg: "Corrupt" } };
    const backend = await place.backend({ lines: [...reports(), threw] });
    const { spec, ...start } = await place.request(later);
    const session = await backend.startResident(spec, start);
    try {
      expect((await session.runTurn("One.")).exitReason).toBe("completed");
      const second = await session.runTurn("Two.");
      expect(second).toMatchObject({ exitReason: "error", error: "Corrupt" });
      expect(second.resumeFailed).toBeUndefined();
    } finally {
      await session.close();
    }
  });

  it("counts a turn from the service's record as it came, whose input leaves the cached tokens out", async () => {
    // A live turn's own count, and the record once it also held two small requests of the SDK's.
    const ran = { inputTokens: 62_218, outputTokens: 624, cacheReadTokens: 43_520 };
    const kept = { inputTokens: 26_638, outputTokens: 706, cacheReadTokens: 43_520 };
    const backend = await place.backend({
      lines: says("", {
        structured: STATUS,
        usage: { ...ran, cacheWriteTokens: 0, totalTokens: 62_842 },
      }),
      usage: [
        {
          usage: { ...kept, cacheWriteTokens: 0, totalTokens: 70_864 },
          cost: { rawCostCents: 6.5487, chargedCents: 6.5487 },
          runs: [],
        },
      ],
    });
    const result = await backend.runTurn(await place.request());
    expect(result).toMatchObject({ usage: kept, sessionUsage: kept });
    expect(result.costUsd).toBeCloseTo(0.065487);
    expect((await place.calls()).filter(({ call: name }) => name === "getUsage")).toHaveLength(1);
  });

  it("counts a resumed turn from the board's totals, and one the record lags behind by its own requests", async () => {
    const soFar = {
      ...later,
      usageSoFar: { inputTokens: 100, outputTokens: 12, cacheReadTokens: 60, cacheWriteTokens: 0 },
      costSoFarUsd: 0.25,
    };
    await (await place.backend({ lines: reports() })).runTurn(await place.request());
    // Behind at first, then with a sub-agent's 300 on top of the prompt's own.
    const caughtUp = await place.backend({
      lines: reports(),
      usage: [record(100, 12, 60, 25), record(400, 32, 160, 40)],
    });
    const second = await caughtUp.runTurn(await place.request(soFar));
    expect(second.usage).toMatchObject({
      inputTokens: 300,
      outputTokens: 20,
      cacheReadTokens: 100,
    });
    expect(second.costUsd).toBeCloseTo(0.15);
    expect(second.sessionCostUsd).toBeCloseTo(0.4);

    const behind = await place.backend({ lines: reports(), usage: [record(100, 12, 60, 25)] });
    const third = await behind.runTurn(await place.request(soFar));
    expect(third).toMatchObject({
      usage: { inputTokens: 40, outputTokens: 10, cacheReadTokens: 60 },
      costUsd: 0,
      sessionUsage: { inputTokens: 140, outputTokens: 22, cacheReadTokens: 120 },
      sessionCostUsd: 0.25,
    });
  });

  it("starts from the record where the board holds no totals, and claims none where that can't be read", async () => {
    await (await place.backend({ lines: reports() })).runTurn(await place.request());
    const known = await place.backend({
      lines: reports(),
      usage: [record(400, 50, 600, 90), record(440, 60, 660, 95)],
    });
    const result = await known.runTurn(await place.request(later));
    expect(result).toMatchObject({
      usage: { inputTokens: 40, outputTokens: 10, cacheReadTokens: 60 },
      sessionUsage: { inputTokens: 440, outputTokens: 60, cacheReadTokens: 660 },
    });
    expect(result.costUsd).toBeCloseTo(0.05);

    const unread = await (
      await place.backend({ lines: reports() })
    ).runTurn(await place.request(later));
    expect(unread).toMatchObject({
      usage: { inputTokens: 40, outputTokens: 10, cacheReadTokens: 60 },
      costUsd: 0,
    });
    expect(unread).not.toHaveProperty("sessionUsage");
  });
});

describe("a warm session", () => {
  it("keeps its process and session between turns, checks the board before each, and closes both", async () => {
    const backend = await place.backend({
      lines: [...reports(), ...reports()],
      usage: [record(40, 10, 60), record(80, 20, 120)],
    });
    const { spec, prompt, ...start } = await place.request();
    const session = await backend.startResident(spec, start);
    expect((await session.runTurn(prompt)).sessionUsage).toMatchObject({ outputTokens: 10 });
    const second = await session.runTurn("And more.");
    expect(second.usage).toMatchObject({ inputTokens: 40, outputTokens: 10, cacheReadTokens: 60 });
    expect(second.sessionUsage).toMatchObject({ outputTokens: 20 });
    expect(board.asked).toEqual(["initialize", "tools/list", "initialize", "tools/list"]);

    board.mode = { status: 503 };
    await expect(session.runTurn("Again.")).rejects.toBeInstanceOf(TransientError);
    await session.close();
    expect((await place.calls()).map(({ call: name }) => name)).toEqual([
      "create",
      "send",
      "getUsage",
      "send",
      "getUsage",
      "dispose",
      "store-dispose",
    ]);
    await expect(session.runTurn("Late.")).rejects.toThrow("the resident session has ended");
  });
});

describe("a board that doesn't answer", () => {
  it.each([
    ["never answers", { stall: true }, "no answer within 200 ms"],
    ["fails", { status: 503 }, "the board answered initialize with 503"],
    ["doesn't know the token", { status: 401 }, "the board answered initialize with 401"],
  ])("fails the turn for now, with nothing sent, when it %s", async (_, mode, words) => {
    board.mode = mode;
    const error = await againstBoard();
    expect(error).toBeInstanceOf(TransientError);
    expect(error).toMatchObject({
      message: `the board's MCP handshake failed before the prompt was sent, on each of 2 tries: ${words}`,
    });
    expect(await prompts()).toBe(0);
    // Nothing will name the session again, so nothing of it stays.
    expect(await readdir(place.stateDir)).toEqual([]);
  });

  it("fails the turn for now when nothing listens", async () => {
    const backend = await place.backend({ lines: reports() });
    const request = await place.request({ mcp: { url: await closedUrl(), token: "turn-token" } });
    await expect(backend.runTurn(request)).rejects.toThrow(/2 tries: TypeError: fetch failed/);
    expect(await prompts()).toBe(0);
  });

  it("goes on when the second try is answered", async () => {
    board.mode = { stall: true, once: true };
    expect(await againstBoard()).toMatchObject({ exitReason: "completed" });
  });

  it("fails the turn for good when it lists no tools", async () => {
    board.mode = { bare: true };
    const error = await againstBoard();
    expect(error).not.toBeInstanceOf(TransientError);
    expect(error).toMatchObject({ message: expect.stringContaining("lists no tools") });
  });
});

describe("a steer and a stop", () => {
  it("takes a steer at once and shows it once the model has it", async () => {
    let taken: Promise<boolean> | undefined;
    const lines = steered({ k: "steer", v: "complete_delivered" }, ...reports().slice(1));
    const { events } = await during(lines, (control) => {
      taken = control.steer({ id: "steer-1", text: "One more thing." });
      // The answer to it and what the model says next are then read from the channel at once.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
    });
    expect(await taken).toBe(true);
    expect(events.map((event) => event.type)).toEqual([
      "turn_started",
      "tool_call",
      "steered",
      "text",
      "turn_completed",
    ]);
    expect(await place.calls()).toContainEqual({ call: "steer", text: "One more thing." });
  });

  it("shows no steer the prompt ended without", async () => {
    const { events, exitReason } = await during(steered(...reports().slice(1)), (control) =>
      control.steer({ id: "steer-1", text: "Too late." }),
    );
    expect(exitReason).toBe("completed");
    expect(events.map((event) => event.type)).not.toContain("steered");
  });

  const cancelled: Line[] = [
    { k: "msg", v: { type: "status", status: "CANCELLED" } },
    { k: "result", v: { status: "cancelled" } },
  ];

  it("cancels the prompt of a stopped turn, which reports no error", async () => {
    const result = await during(steered(...cancelled), (control) => control.stop());
    expect(result).toMatchObject({ exitReason: "stopped", status: null });
    expect(result).not.toHaveProperty("error");
    expect((await place.calls()).filter(({ call: name }) => name === "send")).toHaveLength(1);
  });

  it("kills a process that won't stop", async () => {
    const result = await during(steered({ k: "stall" }), (control) => control.stop(), {
      stopGraceMs: 50,
    });
    expect(result.exitReason).toBe("stopped");
  });

  it("cancels the prompt of a turn past its time", async () => {
    const result = await during(steered(...cancelled), () => undefined, { timeoutMs: 500 });
    expect(result).toMatchObject({ exitReason: "timeout", error: "turn exceeded 500 ms" });
  });

  it("sends nothing when the stop comes before the session has opened", async () => {
    board.mode = { stall: true };
    const backend = await place.backend({ lines: reports() });
    const control = new TurnControl();
    const turn = backend.runTurn(await place.request(), undefined, control);
    await vi.waitFor(() => expect(board.asked).toHaveLength(1), 10_000);
    control.stop();
    await expect(turn).rejects.toThrow("the turn was stopped before the session opened");
    expect((await place.calls()).filter(({ call: name }) => name === "send")).toEqual([]);
  });
});

describe("a failure", () => {
  it.each([
    [undefined, "grok", "Grok and Composer models"],
    ["composer-2.5", "grok", "Grok and Composer models"],
    ["gemini-4-neon", "3p", "third-party models"],
    ["default", "auto", "Auto models"],
  ])(
    "on %s, holds the turns of the %s pool alone once a limit is used up",
    async (model, key, label) => {
      const spent = { message: "Usage limit exceeded", code: "PRO_USER_USAGE_LIMIT" };
      const result = await failed(spent, model);
      const observedAt = "2026-12-30T12:00:00.000Z";
      expect(result).toMatchObject({
        exitReason: "error",
        error: "usage limit reached: Usage limit exceeded",
        quota: {
          observedAt,
          source: "turn",
          status: "warning",
          pools: [{ key, label, limited: true, limitedUntil: null, observedAt }],
        },
      });
      expect(result).not.toHaveProperty("transient");
    },
  );

  it("goes again for a service that is away, and not for a request it refused", async () => {
    expect(await failed({ message: "The service is away", code: "unavailable" })).toMatchObject({
      error: "The service is away",
      transient: true,
    });
    const refused = await failed({ message: "Request blocked", code: "OPENAI" });
    expect(refused).toMatchObject({ exitReason: "error", error: "Request blocked" });
    expect(refused).not.toHaveProperty("transient");
    expect(refused).not.toHaveProperty("quota");
  });

  it("fails the turn for now when the session never opens, keeping nothing of it", async () => {
    const backend = await place.backend({ lines: [{ k: "stall" }] }, { openLimitMs: 100 });
    const turn = backend.runTurn(await place.request());
    await expect(turn).rejects.toBeInstanceOf(TransientError);
    await expect(turn).rejects.toThrow("Grok Build did not open the session within 100 ms");
    expect(await readdir(place.stateDir)).toEqual([]);
  });

  it("fails the turn with what a dying process said, after what it had done", async () => {
    const lines: Line[] = [
      { k: "run" },
      call("1", "shell", "running", { args: { command: "make" } }),
      { k: "crash", v: "out of memory" },
    ];
    const result = await (await place.backend({ lines })).runTurn(await place.request());
    expect(result).toMatchObject({
      exitReason: "error",
      error: "the session's process ended on its own: out of memory",
    });
    expect(stepsOf(result.events)).toEqual([["call", "Bash", { command: "make" }]]);
  });
});

describe("the session's process", () => {
  it("ends once the runner's side of the channel has gone, as when the runner died", async () => {
    const child = fork(CHILD, [], { execArgv: [], stdio: "ignore" });
    const ended = once(child, "exit");
    child.disconnect();
    expect(await ended).toEqual([0, null]);
  });

  it("isn't started where the SDK is missing", async () => {
    const backend = await place.backend({ lines: reports() }, { sdkDir: place.cwd });
    await expect(backend.runTurn(await place.request())).rejects.toThrow(
      `@cursor/sdk is not installed in ${place.cwd}`,
    );
  });
});
