import { once } from "node:events";
import { mkdir } from "node:fs/promises";
import { createServer, type Server, type ServerResponse } from "node:http";
import path from "node:path";
import { buffer } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { ResumeError, type TurnRequest } from "@stellaris/runner-core";
import { afterEach, beforeEach, expect, it } from "vitest";
import { GrokBackend } from "./backend.js";
import { startStubBoard, type StubBoard } from "./testing/board.js";
import { CHILD, society, type Society } from "./testing/harness.js";

/**
 * The real `@cursor/sdk`, with no key and a local server in its service's place: what the SDK does
 * by itself, with no model and nothing sent out. The server refuses every request, as the service
 * does one with no key, unless a test has it take the sign-in, ask for what goes with the prompt,
 * and then refuse the prompt.
 */

const packageDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

let board: StubBoard;
let place: Society;
let backend: GrokBackend;
let service: Server;
/** What the service refuses a prompt with, once it takes the sign-in. */
let refusal: object | undefined;
/** What the SDK sent of the workspace and the rules with each prompt, which the service asks for. */
let contexts: string[];

beforeEach(async () => {
  board = await startStubBoard("turn-token");
  place = await society(board);
  refusal = undefined;
  contexts = [];
  let run: ServerResponse | undefined;
  service = createServer((request, response) => {
    const answer = (status: number, type: string, body: string | Buffer): void => {
      response.writeHead(status, { "content-type": type }).end(body);
    };
    if (refusal === undefined) {
      answer(401, "application/json", JSON.stringify({ code: "unauthenticated", message: "" }));
    } else if (request.url === "/auth/exchange_user_api_key") {
      answer(200, "application/json", JSON.stringify({ accessToken: "a", refreshToken: "b" }));
    } else if (request.url === "/agent.v1.AgentService/RunSSE") {
      run = response.writeHead(200, { "content-type": "application/connect+proto" });
      run.write(frame(0, CONTEXT_REQUEST));
    } else if (request.url === "/aiserver.v1.BidiService/BidiAppend") {
      void (async () => {
        const sent = appended(await buffer(request));
        answer(200, "application/proto", "");
        if (sent.includes("AGENTS.md")) {
          contexts.push(sent);
          run?.end(frame(2, Buffer.from(JSON.stringify({ error: refusal }))));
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
  backend = new GrokBackend({
    sdkDir: packageDir,
    stateDir: place.stateDir,
    childPath: CHILD,
    recordWaitsMs: [],
    env: {
      ...Object.fromEntries(keys),
      HOME: place.dir,
      CURSOR_API_BASE_URL: url,
      CURSOR_BACKEND_URL: url,
    },
  });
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

/** The service's `ErrorDetails` in protobuf: its error code, then the title and text of it. */
function errorDetails(code: number, title: string, detail: string): object {
  const texts = Buffer.concat([
    bytesField(1, Buffer.from(title)),
    bytesField(2, Buffer.from(detail)),
  ]);
  const value = Buffer.concat([Buffer.from([8, code]), bytesField(2, texts)]);
  return { type: "aiserver.v1.ErrorDetails", value: value.toString("base64").replace(/=+$/, "") };
}

it("starts a session with the board's tools, resumes it in another process, and finds it from no other folder", async () => {
  const started = await backend.runTurn(await place.request());
  // It gets as far as asking for the model.
  expect(started).toMatchObject({
    exitReason: "error",
    error: expect.stringMatching(/^Not logged in to Grok Build: /),
  });
  const own = ["initialize", "tools/list"];
  expect(board.asked.slice(0, 2)).toEqual(own);
  expect(board.asked.slice(2)).toEqual(expect.arrayContaining(own));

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

it("reads a plan used up from the service's refusal, and holds the turns that wait", async () => {
  // PRO_USER_USAGE_LIMIT, 10 in the SDK's table of codes.
  const details = [errorDetails(10, "You've hit your usage limit", "Upgrade to continue.")];
  refusal = { code: "resource_exhausted", message: "Error", details };
  expect(await backend.runTurn(await place.request())).toMatchObject({
    exitReason: "error",
    error: "usage limit reached: You've hit your usage limit Upgrade to continue.",
    quota: { source: "turn", status: "limited", limitedUntil: null },
  });
});

it("sends instructions no rules file can hold whole, and again after a first prompt that was refused", async () => {
  const instructions = Array.from({ length: 5_000 }, (_, at) => `Rule ${at}: à la carte.`);
  refusal = { code: "resource_exhausted", message: "Error", details: [errorDetails(10, "", "No")] };
  await backend.runTurn(await place.request({ instructions: instructions.join("\n") }));
  await backend.runTurn(await place.request({ newSession: false, instructions: "Changed." }));
  expect(contexts).toHaveLength(2);
  for (const context of contexts) {
    expect(context.match(/Rule \d+: à la carte\./g)).toEqual(instructions);
  }
});

it("is told there is no sign-in without a key", async () => {
  expect(await backend.checkSetup()).toMatchObject({
    gap: "signed_out",
    detail: expect.stringContaining("API key is required"),
  });
});
