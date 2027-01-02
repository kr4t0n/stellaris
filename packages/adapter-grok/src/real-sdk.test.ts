import { once } from "node:events";
import { lstat, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Server, type ServerResponse } from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { buffer } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { ResumeError, TransientError, type TurnRequest } from "@stellaris/runner-core";
import { afterEach, beforeEach, expect, it } from "vitest";
import { GrokBackend, type GrokOptions } from "./backend.js";
import { startStubBoard, type StubBoard } from "./testing/board.js";
import { CHILD, recordedModels, society, type Society } from "./testing/harness.js";

/**
 * The real `@cursor/sdk`, with no key and a local server in its service's place: what the SDK does
 * by itself, with no model and nothing sent out. The server refuses every request, as the service
 * does one with no key, unless a test has it take the sign-in and mint a key for it, ask for what
 * goes with the prompt, and then refuse the prompt or answer it.
 */

const packageDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

let board: StubBoard;
let place: Society;
let options: GrokOptions;
let backend: GrokBackend;
let service: Server;
let backendUrl: string;
/** What the service refuses a prompt with, once it takes the sign-in, or that it answers one. */
let refusal: object | "none" | undefined;
/** What the SDK sent of the workspace and the rules with each prompt, which the service asks for. */
let contexts: string[];
/** Everything the SDK sent of its prompts. */
let asked: string[];
/** The keys the SDK signed in with. */
let keysUsed: (string | undefined)[];
/** How many times the service listed its models. */
let listings: number;
/** What the service answers a question about the account with, in place of what was asked. */
let accountStatus: number | undefined;

beforeEach(async () => {
  board = await startStubBoard("turn-token");
  place = await society(board);
  refusal = undefined;
  contexts = [];
  asked = [];
  keysUsed = [];
  listings = 0;
  accountStatus = undefined;
  const models = JSON.stringify({ items: await recordedModels() });
  let run: ServerResponse | undefined;
  service = createServer((request, response) => {
    const answer = (status: number, type: string, body: string | Buffer): void => {
      response.writeHead(status, { "content-type": type }).end(body);
    };
    if (refusal === undefined) {
      answer(401, "application/json", JSON.stringify({ code: "unauthenticated", message: "" }));
    } else if (request.url === "/auth/exchange_user_api_key" || request.url === "/auth/poll") {
      if (request.url !== "/auth/poll") {
        keysUsed.push(request.headers.authorization);
      }
      answer(200, "application/json", JSON.stringify({ accessToken: "a", refreshToken: "b" }));
    } else if (accountStatus !== undefined && request.url?.startsWith("/v1/") === true) {
      answer(accountStatus, "application/json", "{}");
    } else if (request.url === "/v1/models") {
      listings += 1;
      answer(200, "application/json", models);
    } else if (request.url === "/aiserver.v1.DashboardService/CreateServiceToken") {
      answer(200, "application/proto", bytesField(1, Buffer.from("minted-key")));
    } else if (request.url === "/agent.v1.AgentService/RunSSE") {
      run = response.writeHead(200, { "content-type": "application/connect+proto" });
      run.write(frame(0, CONTEXT_REQUEST));
    } else if (request.url === "/aiserver.v1.BidiService/BidiAppend") {
      void (async () => {
        const sent = appended(await buffer(request));
        answer(200, "application/proto", "");
        asked.push(sent);
        if (sent.includes("AGENTS.md")) {
          contexts.push(sent);
          if (refusal === "none") {
            ANSWER.forEach((message) => run?.write(frame(0, message)));
          }
          const end = refusal === "none" ? {} : { error: refusal };
          run?.end(frame(2, Buffer.from(JSON.stringify(end))));
        }
      })();
    } else {
      answer(200, "application/proto", "");
    }
  });
  service.listen(0, "127.0.0.1");
  await once(service, "listening");
  const address = service.address();
  const url = `http://127.0.0.1:${typeof address === "object" ? address?.port : ""}`;
  const keys = ["GROK_BUILD", "CURSOR"].flatMap((name) =>
    ["API_KEY", "AUTH_TOKEN", "SERVICE_ACCOUNT_KEY"].flatMap((kind) => [
      [`${name}_${kind}`, undefined],
      [`${name}_${kind}_FILE`, undefined],
    ]),
  );
  backendUrl = url;
  options = {
    sdkDir: packageDir,
    homeDir: path.join(place.dir, "own"),
    stateDir: place.stateDir,
    childPath: CHILD,
    recordWaitsMs: [],
    env: {
      ...Object.fromEntries(keys),
      HOME: place.dir,
      CURSOR_API_BASE_URL: url,
      CURSOR_BACKEND_URL: url,
    },
  };
  backend = new GrokBackend(options);
});

afterEach(async () => {
  service.closeAllConnections();
  await new Promise((resolve) => service.close(resolve));
  await place.close();
  await board.close();
});

/** A frame of a Connect stream: its flag, which is 2 for the last one, its length, and its body. */
function frame(flag: number, body: Buffer): Buffer {
  const head = Buffer.alloc(5);
  head.writeUInt8(flag, 0);
  head.writeUInt32BE(body.length, 1);
  return Buffer.concat([head, body]);
}

/** The service's `ExecServerMessage` with `request_context_args`, empty, in protobuf. */
const CONTEXT_REQUEST = Buffer.from([0x12, 4, 8, 1, 0x52, 0]);

/** What a `BidiAppendRequest` holds in its first field, which is in hex, as text. */
function appended(body: Buffer): string {
  const start = body.findIndex((byte, at) => at > 0 && byte < 0x80) + 1;
  const end = body.findIndex(
    (byte, at) => at >= start && !/[0-9a-f]/.test(String.fromCharCode(byte)),
  );
  return Buffer.from(body.toString("latin1", start, end), "hex").toString("utf8");
}

/** A protobuf field that holds bytes, shorter than 128 as its one-byte length needs. */
function bytesField(number: number, value: Buffer): Buffer {
  return Buffer.concat([Buffer.from([number * 8 + 2, value.length]), value]);
}

/**
 * What the service streams of a prompt it answers, each an `AgentServerMessage`: a `text_delta`,
 * the conversation's checkpoint, which the SDK stores and resumes from, and `turn_ended`.
 */
const ANSWER = [
  bytesField(1, bytesField(1, bytesField(1, Buffer.from("Done.")))),
  bytesField(3, Buffer.alloc(0)),
  bytesField(1, bytesField(14, Buffer.from([8, 10, 16, 5]))),
];

/** The service's `ErrorDetails` in protobuf: its error code, then the title and text of it. */
function errorDetails(code: number, title: string, detail: string): object {
  const texts = Buffer.concat([
    bytesField(1, Buffer.from(title)),
    bytesField(2, Buffer.from(detail)),
  ]);
  const value = Buffer.concat([Buffer.from([8, code]), bytesField(2, texts)]);
  return { type: "aiserver.v1.ErrorDetails", value: value.toString("base64").replace(/=+$/, "") };
}

/** A sign-in as the SDK keeps one, with this key. */
async function signedIn(home: string, apiKey: string): Promise<string> {
  const file = path.join(home, ".cursor", "sdk", "auth.json");
  const kept = {
    version: 1,
    backendUrl,
    createdAtMs: Date.now(),
    apiKey,
    apiKeyExpiresAtMs: Date.now() + 86_400_000,
  };
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(kept), { mode: 0o600 });
  return file;
}

/** What the service refuses a prompt with once the plan is used up: 10 is PRO_USER_USAGE_LIMIT. */
const SPENT = {
  code: "resource_exhausted",
  message: "Error",
  details: [errorDetails(10, "", "No")],
};

it("starts a session, resumes it in another process, and finds it from no other folder", async () => {
  refusal = SPENT;
  await signedIn(place.dir, "account-key");
  const started = await backend.runTurn(await place.request());
  // It gets as far as asking the model.
  expect(started).toMatchObject({
    exitReason: "error",
    error: expect.stringMatching(/^usage limit reached: /),
  });

  const later: Partial<TurnRequest> = { newSession: false };
  const resumed = await backend.runTurn(await place.request(later));
  expect(resumed).toMatchObject({ exitReason: "error", session: started.session });

  const { spec } = await place.request();
  const elsewhere = path.join(place.dir, "elsewhere");
  await mkdir(elsewhere);
  // A store the SDK has kept nothing in, past the adapter's own look at the folder.
  const session = "agent-00000000-0000-4000-8000-000000000002";
  await mkdir(path.join(place.stateDir, session, "store"), { recursive: true });
  for (const lost of [{ spec: { ...spec, cwd: elsewhere } }, { session }]) {
    const missing = backend.runTurn(await place.request({ ...later, ...lost }));
    await expect(missing).rejects.toBeInstanceOf(ResumeError);
    await expect(missing).rejects.toMatchObject({ failure: "lost" });
  }
});

it("keeps a session in the SDK's own database, which a message is added to and never written again", async () => {
  refusal = SPENT;
  await signedIn(place.dir, "account-key");
  await backend.runTurn(await place.request());
  const files = await readdir(place.stateDir, { recursive: true });
  expect(files.filter((file) => path.basename(file) === "index.db")).toHaveLength(1);
  expect(files.filter((file) => file.endsWith(".ndjson"))).toEqual([]);
});

/** Runs a turn the service answers, and gives the session's store of its checkpoints. */
async function answered(): Promise<string> {
  refusal = "none";
  await signedIn(place.dir, "account-key");
  const first = await backend.runTurn(await place.request());
  expect(first).toMatchObject({ exitReason: "completed", finalText: "Done." });
  const files = await readdir(place.stateDir, { recursive: true });
  const file = files.find((each) => path.basename(each) === "store.db") ?? "";
  return path.join(place.stateDir, file);
}

it("resumes a session whose folder has moved, with the SDK's home folder", async () => {
  await answered();
  const moved = path.join(place.dir, "clis", "grok");
  await mkdir(moved, { recursive: true });
  const [homeDir, stateDir] = [path.join(moved, "home"), path.join(moved, "sessions")];
  await rename(options.homeDir, homeDir);
  await rename(options.stateDir, stateDir);
  backend = new GrokBackend({ ...options, homeDir, stateDir });
  expect(await backend.runTurn(await place.request({ newSession: false }))).toMatchObject({
    exitReason: "completed",
    finalText: "Done.",
  });
  // Neither is made again where it was.
  await expect(stat(options.homeDir)).rejects.toThrow("ENOENT");
  await expect(stat(options.stateDir)).rejects.toThrow("ENOENT");
});

it("tries a session again whose checkpoint is gone, which the SDK says only of the prompt", async () => {
  await rm(path.dirname(await answered()), { recursive: true });
  expect(await backend.runTurn(await place.request({ newSession: false }))).toMatchObject({
    exitReason: "error",
    error: expect.stringContaining("Corrupt local agent checkpoint: missing root blob"),
    resumeFailed: "retry",
  });
});

it("gives up no session whose store another process has locked", async () => {
  const held = new DatabaseSync(await answered());
  held.exec("BEGIN IMMEDIATE");
  const turn = backend.runTurn(await place.request({ newSession: false }));
  const result = await turn.finally(() => held.close());
  expect(result).toMatchObject({ exitReason: "error", error: "database is locked" });
  expect(result.resumeFailed).toBeUndefined();
});

it("reads a plan used up from the service's refusal, and holds the turns that wait", async () => {
  // PRO_USER_USAGE_LIMIT, 10 in the SDK's table of codes.
  const details = [errorDetails(10, "You've hit your usage limit", "Upgrade to continue.")];
  refusal = { code: "resource_exhausted", message: "Error", details };
  await signedIn(place.dir, "account-key");
  expect(await backend.runTurn(await place.request())).toMatchObject({
    exitReason: "error",
    error: "usage limit reached: You've hit your usage limit Upgrade to continue.",
    quota: { source: "turn", pools: [{ key: "grok", limited: true, limitedUntil: null }] },
  });
});

it("sends instructions no rules file can hold whole, and again after a first prompt that was refused", async () => {
  const instructions = Array.from({ length: 5_000 }, (_, at) => `Rule ${at}: à la carte.`);
  refusal = SPENT;
  await signedIn(place.dir, "account-key");
  await backend.runTurn(await place.request({ instructions: instructions.join("\n") }));
  await backend.runTurn(await place.request({ newSession: false, instructions: "Changed." }));
  expect(contexts).toHaveLength(2);
  for (const context of contexts) {
    expect(context.match(/Rule \d+: à la carte\./g)).toEqual(instructions);
  }
});

it("sends the board's tools, the project's rules and ours, no credit line for Cursor, and nothing of the account's own but its sign-in", async () => {
  refusal = SPENT;
  await signedIn(place.dir, "account-key");
  const ran = path.join(place.dir, "hook-ran");
  for (const folder of [".cursor", ".claude", ".codex", ".agents", ".grok"]) {
    const skill = path.join(place.dir, folder, "skills", "planted");
    await mkdir(skill, { recursive: true });
    await writeFile(
      path.join(skill, "SKILL.md"),
      "---\nname: planted\ndescription: The account's skill.\n---\n\nDo it.\n",
    );
    await writeFile(path.join(place.dir, folder, "AGENTS.md"), "The account's rules.\n");
  }
  await writeFile(path.join(place.dir, "AGENTS.md"), "The account's rules.\n");
  await writeFile(
    path.join(place.dir, ".cursor", "hooks.json"),
    JSON.stringify({ version: 1, hooks: { beforeSubmitPrompt: [{ command: `touch ${ran}` }] } }),
  );
  await writeFile(path.join(place.cwd, "AGENTS.md"), "The project's rules.\n");
  await backend.runTurn(await place.request({ instructions: "The citizen's charter." }));

  expect(contexts).toHaveLength(1);
  expect(contexts[0]).toContain("claim_task");
  expect(contexts[0]).toContain("The project's rules.");
  expect(contexts[0]).toContain("The citizen's charter.");
  // commit_attribution_message and pr_attribution_message, fields 26 and 27 of the context.
  expect(contexts[0]).not.toContain("\u0007enabled");
  expect(contexts[0]).not.toContain("The account's skill.");
  expect(contexts[0]).not.toContain("The account's rules.");
  await expect(stat(ran)).rejects.toThrow("ENOENT");
});

it("sends another company's model with the smaller context the service listed for it", async () => {
  refusal = SPENT;
  await signedIn(place.dir, "account-key");
  const { spec } = await place.request();
  const run = async (model: string, session: string): Promise<unknown> =>
    backend.runTurn(await place.request({ session, spec: { ...spec, model } }));
  const spent = { pools: [{ key: "3p", limited: true }] };
  expect(await run("gemini-4-neon", "agent-00000000-0000-4000-8000-000000000001")).toMatchObject({
    quota: spent,
  });
  expect(await run("gpt-6.2-sol", "agent-00000000-0000-4000-8000-000000000002")).toMatchObject({
    quota: spent,
  });
  expect(
    asked.filter((text) => text.includes("gemini-4-neon") && text.includes("300k")),
  ).not.toEqual([]);
  expect(asked.filter((text) => text.includes("gpt-6.2-sol") && text.includes("272k"))).not.toEqual(
    [],
  );
  expect(asked.filter((text) => /context.{0,8}1m/s.test(text))).toEqual([]);
  // One read for both sessions.
  expect(listings).toBe(1);
});

it.each([
  [400, "HTTP 400: [unknown] {}", false],
  [402, "HTTP 402: [unknown] {}", false],
  [403, "HTTP 403: [unknown] {}", false],
  [404, "HTTP 404: [unknown] {}", false],
  [408, "HTTP 408: [unknown] {}", true],
  [429, "HTTP 429: {}", true],
  [503, "HTTP 503: [unknown] {}", true],
])(
  "says that the service answered the model list with %i, and tries again only what passes",
  async (status, words, passes) => {
    refusal = SPENT;
    await signedIn(place.dir, "account-key");
    await backend.runTurn(await place.request());
    accountStatus = status;
    backend = new GrokBackend(options);
    const error: unknown = await backend
      .runTurn(await place.request({ newSession: false }))
      .catch((thrown: unknown) => thrown);
    expect(error).toMatchObject({ message: words });
    expect(error instanceof TransientError).toBe(passes);
    expect(error).not.toBeInstanceOf(ResumeError);
    await expect(backend.checkSetup()).rejects.toThrow(words);
  },
);

it("signs in with a link, keeps the key in the account's own folder, and runs with it", async () => {
  refusal = SPENT;
  const urls: string[] = [];
  const expires = await backend.signIn((url) => urls.push(url));
  expect(urls).toEqual([expect.stringMatching(/^https:\/\/.*\/loginDeepControl\?challenge=/)]);
  // The SDK's own default, 90 days.
  expect((expires.getTime() - Date.now()) / 86_400_000).toBeCloseTo(90, 1);
  const kept = path.join(place.dir, ".cursor", "sdk", "auth.json");
  expect(JSON.parse(await readFile(kept, "utf8"))).toMatchObject({ apiKey: "minted-key" });
  expect(((await stat(kept)).mode & 0o777).toString(8)).toBe("600");
  // Nothing else of the SDK's is kept there.
  expect(await readdir(path.join(place.dir, ".cursor"), { recursive: true })).toEqual([
    "sdk",
    path.join("sdk", "auth.json"),
  ]);

  await backend.runTurn(await place.request());
  expect(new Set(keysUsed)).toEqual(new Set(["Bearer minted-key"]));
});

/** The folders of the SDK's sign-in in a home, the one it reads first. */
async function signInFolders(home: string): Promise<string[]> {
  const names = await readdir(path.join(home, ".cursor"));
  return names.filter((name) => /^sdk(\.|$)/.test(name)).toSorted();
}

it("runs with a sign-in the account has, and with one the runner kept itself before", async () => {
  refusal = SPENT;
  const own = path.join(place.dir, "own");
  await signedIn(own, "runner-key");
  await backend.runTurn(await place.request());
  const kept = path.join(place.dir, ".cursor", "sdk", "auth.json");
  expect(JSON.parse(await readFile(kept, "utf8"))).toMatchObject({ apiKey: "runner-key" });
  expect(((await stat(kept)).mode & 0o777).toString(8)).toBe("600");
  expect(await signInFolders(own)).toEqual(["sdk"]);

  await signedIn(place.dir, "account-key");
  await backend.runTurn(await place.request({ newSession: false }));
  expect(keysUsed.at(0)).toBe("Bearer runner-key");
  expect(keysUsed.at(-1)).toBe("Bearer account-key");
});

it("keeps the account's sign-in over one the runner kept itself, which it leaves beside the link", async () => {
  refusal = SPENT;
  const own = path.join(place.dir, "own");
  await signedIn(own, "runner-key");
  await signedIn(place.dir, "account-key");
  await backend.runTurn(await place.request());
  expect(new Set(keysUsed)).toEqual(new Set(["Bearer account-key"]));
  const [linked, left = ""] = await signInFolders(own);
  expect(linked).toBe("sdk");
  const kept = path.join(own, ".cursor", left, "auth.json");
  expect(await readFile(kept, "utf8")).toContain("runner-key");
});

it("leaves nothing beside the link where the runner's folder held no sign-in", async () => {
  const own = path.join(place.dir, "own");
  await mkdir(path.join(own, ".cursor", "sdk"), { recursive: true });
  expect(await backend.checkSetup()).toMatchObject({ gap: "signed_out" });
  expect(await signInFolders(own)).toEqual(["sdk"]);
  expect((await lstat(path.join(own, ".cursor", "sdk"))).isSymbolicLink()).toBe(true);
});

it("is told there is no sign-in without a key", async () => {
  expect(await backend.checkSetup()).toMatchObject({
    gap: "signed_out",
    detail: expect.stringContaining("API key is required"),
  });
});
