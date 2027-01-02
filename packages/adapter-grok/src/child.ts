import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import type { ModelListItem, Run, RunResult, SDKAgent } from "@cursor/sdk";
import type { SqliteLocalAgentStore } from "@cursor/sdk/sqlite";
import type {
  Answer,
  FromSdk,
  ListedModel,
  NumberedRequest,
  OpenRequest,
  PromptEnd,
  PromptRequest,
  SdkFailure,
  SessionRecord,
} from "./protocol.js";

/**
 * The process that holds one session's SDK. The SDK writes its log to stdout and takes a key from
 * the environment, so it runs apart from the runner: requests and answers go over Node's message
 * channel, and so does the board's token, which no environment or command line shows. It imports
 * nothing of the package as it runs, since it is started as a file of its own.
 */

type Sdk = typeof import("@cursor/sdk") & typeof import("@cursor/sdk/sqlite");

let sdk: Sdk | undefined;
let agent: SDKAgent | undefined;
let store: SqliteLocalAgentStore | undefined;
/** The prompt in flight, from the moment it is sent; a steer or a cancel waits for its run. */
let running: Promise<Run> | undefined;
/** Whether the next prompt is the first since the session was resumed. */
let resumed = false;

function tell(message: FromSdk): void {
  if (process.connected) {
    process.send?.(message);
  }
}

function failureOf(error: unknown): SdkFailure {
  if (!(error instanceof Error)) {
    return { message: String(error) };
  }
  const code = "code" in error && typeof error.code === "string" ? error.code : undefined;
  const status = "status" in error && typeof error.status === "number" ? error.status : undefined;
  const sqlite = sqliteCodeOf(error);
  return {
    // Of the model list and the sign-in check, the SDK's words leave the service's HTTP status out.
    message: status === undefined ? error.message : `HTTP ${status}: ${error.message}`,
    name: error.name,
    ...(code === undefined ? {} : { code }),
    ...(sqlite === undefined ? {} : { sqlite }),
  };
}

/** The result code of Node's SQLite, which the SDK keeps only as the cause of an error of its own. */
function sqliteCodeOf(error: unknown): number | undefined {
  if (!(error instanceof Error)) {
    return undefined;
  }
  // The low byte is the primary code of an extended one.
  return "errcode" in error && typeof error.errcode === "number"
    ? error.errcode & 0xff
    : sqliteCodeOf(error.cause);
}

function loaded(): Sdk {
  if (sdk === undefined) {
    throw new Error("the SDK is not loaded");
  }
  return sdk;
}

function opened(): SDKAgent {
  if (agent === undefined) {
    throw new Error("no session is open");
  }
  return agent;
}

/**
 * Gives the SDK a home folder of its own. It asks Node for the account's, with no option to name
 * another, and the commands the agent runs, git among them, need the account's in `HOME`.
 */
async function load(entry: string, homeDir: string): Promise<void> {
  Object.assign(os, { homedir: () => homeDir });
  syncBuiltinESMExports();
  sdk = { ...(await import(entry)), ...(await import(new URL("sqlite.js", entry).href)) };
}

async function login(): Promise<number> {
  const { apiKeyExpiresAtMs } = await loaded().Cursor.auth.login({
    openBrowser: false,
    onLoginUrl: (url) => tell({ type: "login-url", url }),
  });
  return apiKeyExpiresAtMs;
}

async function open(request: OpenRequest): Promise<void> {
  const { Agent, SqliteLocalAgentStore } = loaded();
  // The SDK shows each message only once its store holds it, and its other one, of JSONL files,
  // writes the whole session's messages again for each.
  store = await SqliteLocalAgentStore.open({
    workspaceRef: request.cwd,
    stateRoot: request.storeDir,
  });
  const options = {
    model: { id: request.model.id, params: request.model.params.map((each) => ({ ...each })) },
    mcpServers: {
      board: {
        type: "http" as const,
        url: request.mcp.url,
        headers: { Authorization: `Bearer ${request.mcp.token}` },
      },
    },
    local: {
      cwd: request.cwd,
      dirs: [...request.rulesDirs],
      // The workspace's own rules and settings and our folders', none of a parent folder's, and
      // the user's from the home folder of our own, the only source the SDK's attribution has.
      loadParentRules: false,
      settingSources: ["project" as const, "user" as const],
      store,
    },
  };
  agent = request.newSession
    ? await Agent.create({ ...options, agentId: request.session })
    : await Agent.resume(request.session, options);
  resumed = !request.newSession;
}

/** Ends the session, with the commands its turns left running. */
async function close(): Promise<void> {
  const ending = agent;
  const kept = store;
  agent = undefined;
  store = undefined;
  await ending?.[Symbol.asyncDispose]();
  await kept?.dispose();
}

function endOf(end: RunResult): PromptEnd {
  return {
    status: end.status,
    ...(end.result === undefined ? {} : { result: end.result }),
    ...(end.structuredOutput === undefined ? {} : { structured: end.structuredOutput }),
    ...(end.error === undefined ? {} : { error: end.error }),
    ...(end.usage === undefined ? {} : { usage: end.usage }),
  };
}

/** Runs one prompt to its end, or throws when the SDK takes none, before any model call. */
async function prompt(request: PromptRequest): Promise<PromptEnd> {
  // A run that a killed process left open would refuse the session's next prompt; forced, the
  // prompt ends that run first.
  const local = resumed ? { local: { force: true } } : {};
  resumed = false;
  running = opened().send(request.text, {
    ...local,
    ...(request.outputSchema === undefined ? {} : { outputSchema: request.outputSchema }),
    onDelta: ({ update }) => {
      if (update.type === "model-call-completed" && update.usage !== undefined) {
        tell({ type: "model-call", inputTokens: update.usage.inputTokens });
      }
    },
  });
  try {
    const run = await running;
    try {
      for await (const message of run.stream()) {
        tell({ type: "message", message });
      }
    } catch {
      // The run's end below says what cut its stream off.
    }
    // A refusal says that the prompt never ran, so whatever fails a run is how it ended.
    return await run
      .wait()
      .then(endOf, (error: unknown) => ({ status: "error", error: failureOf(error) }));
  } finally {
    running = undefined;
  }
}

async function usage(): Promise<SessionRecord> {
  const record = await opened().getUsage();
  return {
    usage: record.usage,
    ...(record.cost === undefined ? {} : { chargedCents: record.cost.chargedCents }),
  };
}

function listed(model: ModelListItem): ListedModel {
  return {
    id: model.id,
    name: model.displayName,
    params: (model.parameters ?? []).map(({ id, values }) => ({
      id,
      values: values.map(({ value }) => value),
    })),
    defaults: model.variants?.find(({ isDefault }) => isDefault === true)?.params ?? [],
  };
}

async function act(request: NumberedRequest): Promise<Answer> {
  switch (request.op) {
    case "prompt":
      return { to: "prompt", value: await prompt(request) };
    case "steer": {
      const run = await running;
      const outcome = await run?.steer?.(request.text);
      return { to: "steer", value: outcome === "complete_delivered" };
    }
    case "usage":
      return { to: "usage", value: await usage() };
    case "models":
      return { to: "models", value: (await loaded().Cursor.models.list()).map(listed) };
    case "login":
      return { to: "login", value: await login() };
    case "load":
      await load(request.entry, request.homeDir);
      break;
    case "open":
      await open(request);
      break;
    case "cancel":
      await (await running)?.cancel();
      break;
    case "check":
      await loaded().Cursor.me();
      break;
    case "close":
      await close();
      break;
  }
  return { to: "done" };
}

process.on("message", (request: NumberedRequest) => {
  void (async () => {
    const { id } = request;
    try {
      tell({ type: "answer", id, answer: await act(request) });
    } catch (error) {
      tell({ type: "refusal", id, failure: failureOf(error) });
    }
  })();
});

/** How long the SDK may take to let go of its session once the runner is gone. */
const LET_GO_MS = 5_000;

// The runner closes the channel once it is done with the session, and a runner that died closes it
// too, so nothing of the session outlives either.
process.on("disconnect", () => {
  setTimeout(() => process.exit(0), LET_GO_MS).unref();
  void (async () => {
    await close().catch(() => undefined);
    process.exit(0);
  })();
});
