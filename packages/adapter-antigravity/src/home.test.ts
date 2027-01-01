import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { TurnRequest } from "@stellaris/runner-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AntigravityBackend } from "./backend.js";
import { startStubBoard, type StubBoard } from "./testing/board.js";

/**
 * What agy finds in the folder it is started with, in place of the account's `~/.gemini`. CI has no
 * agy, so `loaded` reads the files agy 1.6.2 was seen to load from an account.
 */

let home: string;
let geminiDir: string;
let warned: string[];
let board: StubBoard;

beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), "stellaris-agy-home-"));
  geminiDir = path.join(home, "runner", "antigravity", "home", ".gemini");
  warned = [];
  board = await startStubBoard("stl_turn");
});

afterEach(async () => {
  await board.close();
  await rm(home, { recursive: true, force: true });
});

async function plant(file: string, text: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text);
}

/** The folder a process is started to keep its files in, which it needn't live to answer by. */
async function started(
  start: (backend: AntigravityBackend) => Promise<unknown> = (backend) => backend.listModels(),
): Promise<string> {
  let given = path.join(home, ".gemini");
  const backend = new AntigravityBackend({
    geminiDir,
    env: { HOME: home },
    stderr: (line) => warned.push(line),
    spawn: (args) => {
      const at = args.indexOf("--gemini-dir");
      given = at < 0 ? given : (args[at + 1] ?? given);
      throw new Error("started");
    },
    runPrint: (_, options) => {
      given = path.join(options.env["HOME"] ?? "", ".gemini");
      throw new Error("started");
    },
  });
  await expect(start(backend)).rejects.toThrow("started");
  return given;
}

/** Every path below a folder, none where it isn't there. */
async function below(folder: string): Promise<string[]> {
  const names = await readdir(folder, { recursive: true }).catch(() => []);
  return names.map((name) => path.join(folder, name));
}

/** Every file agy would load from its folder and from the skills beside it. */
async function loaded(folder: string): Promise<string> {
  const files = [
    path.join(folder, "GEMINI.md"),
    path.join(folder, "AGENTS.md"),
    ...(await below(path.join(folder, "config"))),
    ...(await below(path.join(folder, "skills"))),
    ...(await below(path.join(folder, "..", ".agents", "skills"))),
  ];
  const texts = await Promise.all(files.map((file) => readFile(file, "utf8").catch(() => "")));
  return texts.join("\n");
}

function turn(): TurnRequest {
  return {
    spec: {
      agent: "eng-1",
      project: "demo",
      cli: "antigravity",
      runner: "server",
      cwd: home,
      repoDir: home,
      configHome: home,
      boardDir: home,
    },
    session: "pending-1",
    newSession: true,
    prompt: "Do the thing.",
    instructions: "You are an engineer.",
    mcp: { url: board.url, token: "stl_turn" },
    limits: { timeoutMs: 5_000, maxTurns: 10 },
    statusSchema: { type: "object" },
  };
}

describe("the folder Antigravity has in place of the account's", () => {
  it("holds nothing of what the account's owner keeps for themselves, however agy is started", async () => {
    const skill = "---\nname: planted\ndescription: The account's own.\n---\n";
    for (const [file, text] of [
      [".gemini/GEMINI.md", "The account's own."],
      [".gemini/AGENTS.md", "The account's own."],
      [".gemini/config/GEMINI.md", "The account's own."],
      [".gemini/config/AGENTS.md", "The account's own."],
      [".gemini/config/mcp_config.json", '{"mcpServers":{"The account\'s own.":{}}}'],
      [".gemini/config/skills/planted/SKILL.md", skill],
      [".gemini/config/plugins/planted/skills/planted/SKILL.md", skill],
      [".gemini/skills/planted/SKILL.md", skill],
      [".agents/skills/planted/SKILL.md", skill],
    ] as const) {
      await plant(path.join(home, file), text);
    }
    const starts: ((backend: AntigravityBackend) => Promise<unknown>)[] = [
      (backend) => backend.runTurn(turn()),
      (backend) => backend.startResident(turn().spec, turn()),
      (backend) => backend.listModels(),
      (backend) => backend.readQuota(),
    ];
    for (const start of starts) {
      expect(await loaded(await started(start))).not.toContain("The account's own.");
    }
  });

  it("shares the account's sign-in, settings, and conversations, whichever side writes them", async () => {
    const account = path.join(home, ".gemini", "antigravity-cli");
    // As before anyone has signed in or run a turn.
    const state = path.join(await started(), "antigravity-cli");
    expect(path.dirname(state)).not.toBe(path.dirname(account));
    await plant(path.join(account, "antigravity-oauth-token"), "signed in");
    expect(await readFile(path.join(state, "antigravity-oauth-token"), "utf8")).toBe("signed in");
    // agy renews a sign-in by putting a new file in the old one's place.
    await writeFile(path.join(state, "renewed"), "renewed");
    await rename(path.join(state, "renewed"), path.join(state, "antigravity-oauth-token"));
    await started();
    expect(await readFile(path.join(account, "antigravity-oauth-token"), "utf8")).toBe("renewed");
    await plant(path.join(account, "settings.json"), '{"modelProvider":"gemini"}');
    expect(await readFile(path.join(state, "settings.json"), "utf8")).toContain("gemini");
    await plant(path.join(state, "conversations", "1.db"), "saved");
    expect(await readFile(path.join(account, "conversations", "1.db"), "utf8")).toBe("saved");
    expect(warned).toEqual([]);
  });

  it("leaves a folder it finds in the link's place, and says so", async () => {
    const state = path.join(geminiDir, "antigravity-cli");
    await plant(path.join(state, "antigravity-oauth-token"), "a sign-in of its own");
    await started();
    expect(await readFile(path.join(state, "antigravity-oauth-token"), "utf8")).toBe(
      "a sign-in of its own",
    );
    expect(warned).toEqual([expect.stringContaining(state)]);
  });
});
