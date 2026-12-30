import { once } from "node:events";
import { mkdir } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ResumeError, type TurnRequest } from "@stellaris/runner-core";
import { afterEach, beforeEach, expect, it } from "vitest";
import { GrokBackend } from "./backend.js";
import { startStubBoard, type StubBoard } from "./testing/board.js";
import { CHILD, society, type Society } from "./testing/harness.js";

/**
 * The real `@cursor/sdk`, with no key and a local server in its service's place that refuses every
 * request, as the service does one with no key: what the SDK does by itself, with no model and
 * nothing sent out.
 */

const packageDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

let board: StubBoard;
let place: Society;
let backend: GrokBackend;
let service: Server;

beforeEach(async () => {
  board = await startStubBoard("turn-token");
  place = await society(board);
  service = createServer((_, response) => {
    response
      .writeHead(401, { "content-type": "application/json" })
      .end(JSON.stringify({ code: "unauthenticated", message: "no key" }));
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

it("is told there is no sign-in without a key", async () => {
  expect(await backend.checkSetup()).toMatchObject({
    gap: "signed_out",
    detail: expect.stringContaining("API key is required"),
  });
});
