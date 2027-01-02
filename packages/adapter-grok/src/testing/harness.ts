import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { TurnRequest } from "@stellaris/runner-core";
import { turnStatusJsonSchema, type AgentEvent } from "@stellaris/shared";
import { GrokBackend, type GrokOptions } from "../backend.js";
import type { StubBoard } from "./board.js";
import type { Call, Line, Script } from "./fake-sdk.js";

/** What a session on the fake SDK needs around it. Not imported by the adapter itself. */

const here = path.dirname(fileURLToPath(import.meta.url));
/** The process's own source, which Node runs as it is. */
export const CHILD = path.join(here, "..", "child.ts");
const FAKE = path.join(here, "fake-sdk.ts");
const FIXTURES = path.join(here, "..", "..", "fixtures");

export const TASK = "01ARZ3NDEKTSV4RRFFQ69G5FAV";

/** A status object a turn may end with. */
export const STATUS = {
  summary: "Did the work.",
  claimsHeld: [],
  blockedOn: [],
  needsUserDecision: false,
  memoryUpdated: false,
};

/** A usage record of the service's, whose input leaves the cached tokens out, as a run's does not. */
export function record(input: number, output: number, cached: number, cents?: number): unknown {
  return {
    usage: { ...tokens(input, output, cached), totalTokens: input + output + cached },
    ...(cents === undefined ? {} : { cost: { rawCostCents: cents, chargedCents: cents } }),
    runs: [],
  };
}

/** A run's own counts, whose input holds the cached tokens. */
export function tokens(input: number, output: number, cached: number): Record<string, number> {
  return {
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: cached,
    cacheWriteTokens: 0,
    totalTokens: input + output,
  };
}

export async function recorded(name: string): Promise<Line[]> {
  const text = await readFile(path.join(FIXTURES, `${name}-recorded.jsonl`), "utf8");
  return text.trim().split("\n").map(parseLine);
}

export function parseLine(line: string): Line {
  return JSON.parse(line);
}

/** The 45 models an account listed on 2026-12-30, each with its default variant alone. */
export async function recordedModels(): Promise<{ readonly id: string }[]> {
  return JSON.parse(await readFile(path.join(FIXTURES, "models-recorded.json"), "utf8"));
}

/**
 * The names the SDK's sub-agent tool offered a model on 2027-01-02, as that model wrote them out,
 * under the listed model each is of. Left out is `inherit`, and 15 listed models have no name there.
 */
export async function recordedSubagentNames(): Promise<Record<string, readonly string[]>> {
  return JSON.parse(await readFile(path.join(FIXTURES, "subagent-names-recorded.json"), "utf8"));
}

/** A prompt that ran and ended with this message. */
export function says(result: string, more: Record<string, unknown> = {}): Line[] {
  return [
    { k: "run" },
    { k: "msg", v: { type: "assistant", message: { content: [{ type: "text", text: result }] } } },
    { k: "result", v: { status: "finished", result, usage: tokens(100, 10, 60), ...more } },
  ];
}

/** A prompt that ended with a schema's object. */
export function reports(status: unknown = STATUS): Line[] {
  return says(JSON.stringify(status), { structured: status });
}

export interface Society {
  readonly dir: string;
  readonly cwd: string;
  readonly stateDir: string;
  /** The home of the account the backend runs as. */
  readonly account: string;
  /** A backend whose sessions play a script, on the recorded models unless it names others. */
  backend(script: Script, options?: Partial<GrokOptions>): Promise<GrokBackend>;
  request(more?: Partial<TurnRequest>): Promise<TurnRequest>;
  /** Every call the fakes were sent so far, but the reads of the model list. */
  calls(): Promise<Call[]>;
  /** How many times the model list was read so far. */
  listings(): Promise<number>;
  /** The rules file of a session. */
  rules(session: string): string;
  close(): Promise<void>;
}

/** A temp folder with the fake SDK installed in it, a workspace, and a state folder. */
export async function society(board: StubBoard): Promise<Society> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "stellaris-grok-"));
  const cwd = path.join(dir, "work");
  const stateDir = path.join(dir, "state");
  const account = path.join(dir, "account");
  const log = path.join(dir, "calls.jsonl");
  const installed = path.join(dir, "node_modules", "@cursor", "sdk");
  await mkdir(cwd);
  await mkdir(path.join(installed, "dist", "esm"), { recursive: true });
  await writeFile(
    path.join(installed, "package.json"),
    JSON.stringify({ name: "@cursor/sdk", version: "1.7.0", type: "module" }),
  );
  for (const entry of ["index.js", "sqlite.js"]) {
    await writeFile(
      path.join(installed, "dist", "esm", entry),
      `export * from ${JSON.stringify(FAKE)};\n`,
    );
  }
  await writeFile(log, "");
  const logged = async (): Promise<Call[]> =>
    (await readFile(log, "utf8"))
      .split("\n")
      .filter((line) => line !== "")
      .map((line): Call => JSON.parse(line));
  let scripts = 0;
  return {
    dir,
    cwd,
    stateDir,
    account,
    backend: async (script, options = {}) => {
      scripts += 1;
      const file = path.join(dir, `script-${scripts}.json`);
      await writeFile(file, JSON.stringify({ models: await recordedModels(), ...script }));
      return new GrokBackend({
        sdkDir: dir,
        homeDir: path.join(dir, "home"),
        stateDir,
        childPath: CHILD,
        recordWaitsMs: [1],
        ...options,
        env: { HOME: account, FAKE_SDK_SCRIPT: file, FAKE_SDK_LOG: log, ...options.env },
      });
    },
    request: async (more = {}) => ({
      spec: {
        agent: "eng-1",
        project: "demo",
        cli: "grok",
        runner: "runner-1",
        cwd,
        repoDir: cwd,
        configHome: cwd,
        boardDir: cwd,
      },
      session: "agent-00000000-0000-4000-8000-000000000001",
      newSession: true,
      prompt: "Do the work.",
      instructions: "You are eng-1.",
      mcp: { url: board.url, token: board.token },
      limits: { timeoutMs: null },
      statusSchema: turnStatusJsonSchema(),
      ...more,
    }),
    calls: async () => (await logged()).filter(({ call }) => call !== "models"),
    listings: async () => (await logged()).filter(({ call }) => call === "models").length,
    rules: (session) => path.join(stateDir, session, "rules", "AGENTS.md"),
    close: () => rm(dir, { recursive: true, force: true }),
  };
}

/** A turn's tool calls and results in order, as the board's steps show them. */
export function stepsOf(events: readonly AgentEvent[]): unknown[][] {
  return events.flatMap((event) =>
    event.type === "tool_call"
      ? [["call", event.name, event.input]]
      : event.type === "tool_result"
        ? [["result", event.name, event.ok, event.output]]
        : [],
  );
}
