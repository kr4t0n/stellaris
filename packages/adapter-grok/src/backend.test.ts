import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SDK_VERSION } from "./index.js";
import { startStubBoard, type StubBoard } from "./testing/board.js";
import { society, type Society } from "./testing/harness.js";

let board: StubBoard;
let place: Society;

beforeEach(async () => {
  board = await startStubBoard("turn-token");
  place = await society(board);
});

afterEach(async () => {
  await place.close();
  await board.close();
});

it("lists every model the service does, in its order, each with its own efforts", async () => {
  const models = await (await place.backend({ lines: [] })).listModels();
  expect(models).toHaveLength(45);
  expect(models.filter(({ isDefault }) => isDefault).map(({ id }) => id)).toEqual(["grok-4.7"]);
  // Each of the three names the service has for an effort, and none.
  expect(models.filter(({ efforts }) => efforts.length > 0)).toHaveLength(35);
  const shown = new Map(
    models.map(({ id, name, defaultEffort, efforts }) => [
      id,
      [name, defaultEffort, efforts.map((effort) => effort.id).join(" ")],
    ]),
  );
  expect([...shown.keys()].slice(0, 6)).toEqual([
    "auto-smart",
    "default",
    "grok-4.7",
    "grok-4.6",
    "composer-2.5",
    "gemini-4-neon",
  ]);
  expect(shown.get("grok-4.7")).toEqual(["Grok 4.7", "high", "low medium high xhigh"]);
  expect(shown.get("grok-4.5")).toEqual(["Grok 4.5", "high", "low medium high"]);
  expect(shown.get("composer-2.5")).toEqual(["Composer 2.5", undefined, ""]);
  expect(shown.get("gemini-4-neon")).toEqual(["Gemini Neon", "high", "low medium high xhigh"]);
  expect(shown.get("gpt-5.5")).toEqual(["GPT-5.5", "medium", "none low medium high extra-high"]);
  expect(shown.get("muse-spark-1.3")).toEqual([
    "Muse Spark 1.3",
    "high",
    "minimal low medium high xhigh max",
  ]);
  expect(shown.get("gemini-3.1-pro")).toEqual(["Gemini 3.1 Pro", undefined, ""]);
});

describe("the setup check", () => {
  it("finds nothing missing with a key the service takes, and keeps whose it is to itself", async () => {
    const lines: string[] = [];
    const backend = await place.backend({ lines: [] }, { stderr: (line) => lines.push(line) });
    expect(await backend.checkSetup()).toBeNull();
    expect(lines).toEqual([]);
    expect(await place.calls()).toEqual([{ call: "me" }]);
  });

  it("says a key the service refuses is a sign-in that is missing", async () => {
    // As a real run with a wrong key was refused.
    const me = {
      name: "AuthenticationError",
      code: "unauthenticated",
      msg: "Invalid User API Key",
    };
    expect(await (await place.backend({ lines: [], me })).checkSetup()).toMatchObject({
      gap: "signed_out",
      detail: "Grok Build takes no key the runner has: Invalid User API Key",
    });
  });

  it("can't tell while the service is away", async () => {
    const me = { name: "NetworkError", code: "unavailable", msg: "The service is away" };
    const backend = await place.backend({ lines: [], me });
    await expect(backend.checkSetup()).rejects.toThrow("The service is away");
  });

  it("says when the SDK is missing, or is another version than the one the adapter runs", async () => {
    const nowhere = await place.backend({ lines: [] }, { sdkDir: place.cwd });
    expect(await nowhere.checkSetup()).toMatchObject({
      gap: "missing",
      detail: `@cursor/sdk is not installed in ${place.cwd}`,
    });
    await writeFile(
      path.join(place.dir, "node_modules", "@cursor", "sdk", "package.json"),
      JSON.stringify({ version: "1.8.0" }),
    );
    expect(await (await place.backend({ lines: [] })).checkSetup()).toMatchObject({
      gap: "missing",
      detail: `@cursor/sdk in ${place.dir} is 1.8.0, not ${SDK_VERSION}`,
    });
  });
});

it("runs the version its tests and types are pinned to", async () => {
  const manifest: unknown = JSON.parse(
    await readFile(new URL("../package.json", import.meta.url), "utf8"),
  );
  expect(manifest).toMatchObject({ devDependencies: { "@cursor/sdk": SDK_VERSION } });
  // The SDK's licence keeps it out of what is published, which takes a package's dependencies.
  expect(manifest).not.toHaveProperty(["dependencies", "@cursor/sdk"]);
});

describe("signing in", () => {
  it("gives the link, waits for the user, and answers when the key expires, without the key", async () => {
    const said: string[] = [];
    const backend = await place.backend({ lines: [] }, { stderr: (line) => said.push(line) });
    const expires = await backend.signIn((url) => said.push(url));
    expect(expires).toEqual(new Date("2027-03-30T00:00:00.000Z"));
    expect(said).toEqual(["https://cursor.com/loginDeepControl?challenge=c"]);
    expect(await place.calls()).toEqual([{ call: "login", openBrowser: false }]);
  });

  it("says why one did not go through", async () => {
    const login = { name: "AuthenticationError", msg: "Login was not completed" };
    const backend = await place.backend({ lines: [], login });
    await expect(backend.signIn(() => undefined)).rejects.toThrow("Login was not completed");
  });
});
