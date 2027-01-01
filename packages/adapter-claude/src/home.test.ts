import { once } from "node:events";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { text } from "node:stream/consumers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ClaudeAgentBackend } from "./index.js";

/**
 * The real CLI the Agent SDK brings, with a made-up key and a local server in its service's place,
 * which gives every request one answer: which of the account's files a turn sends.
 */

/** A message that says "Done.", as the service streams it. */
const ANSWER = [
  {
    type: "message_start",
    message: {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "claude-opus-5-6",
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 1 },
    },
  },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Done." } },
  { type: "content_block_stop", index: 0 },
  {
    type: "message_delta",
    delta: { stop_reason: "end_turn", stop_sequence: null },
    usage: { output_tokens: 2 },
  },
  { type: "message_stop" },
];

let dir: string;
let service: Server;
/** The bodies of the requests for a model's answer. */
let asked: string[];

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "stellaris-claude-home-"));
  asked = [];
  service = createServer((request, response) => {
    void (async () => {
      const body = await text(request);
      if (request.url?.startsWith("/v1/messages?") !== true && request.url !== "/v1/messages") {
        response.writeHead(404).end();
        return;
      }
      asked.push(body);
      response.writeHead(200, { "content-type": "text/event-stream" });
      for (const event of ANSWER) {
        response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      }
      response.end();
    })();
  });
  service.listen(0, "127.0.0.1");
  await once(service, "listening");
});

afterEach(async () => {
  service.closeAllConnections();
  await new Promise((resolve) => service.close(resolve));
  await rm(dir, { recursive: true, force: true });
});

/** Whose files a turn sends in a workspace below this home, which holds the owner's own. */
async function sent(home: string): Promise<string[]> {
  for (const file of ["CLAUDE.md", ".claude/CLAUDE.md", ".claude/rules/planted.md"]) {
    await mkdir(path.dirname(path.join(home, file)), { recursive: true });
    await writeFile(path.join(home, file), "The account's own.\n");
  }
  const cwd = path.join(home, "stellaris-runner", "worktrees", "eng-1", "demo");
  await mkdir(path.join(cwd, ".claude", "rules"), { recursive: true });
  await writeFile(path.join(cwd, "CLAUDE.md"), "The project's instructions.\n");
  await writeFile(path.join(cwd, ".claude", "rules", "one.md"), "The project's rule.\n");
  const address = service.address();
  const url = `http://127.0.0.1:${typeof address === "object" ? address?.port : ""}`;
  const nowhere = "http://127.0.0.1:9";
  const backend = new ClaudeAgentBackend({
    env: {
      HOME: home,
      CLAUDE_CONFIG_DIR: undefined,
      ANTHROPIC_API_KEY: "sk-ant-made-up",
      ANTHROPIC_AUTH_TOKEN: undefined,
      ANTHROPIC_BASE_URL: url,
      DISABLE_AUTOUPDATER: "1",
      DISABLE_TELEMETRY: "1",
      DISABLE_ERROR_REPORTING: "1",
      HTTP_PROXY: nowhere,
      HTTPS_PROXY: nowhere,
      NO_PROXY: "127.0.0.1",
    },
  });
  await backend.runTurn({
    spec: {
      agent: "eng-1",
      project: "demo",
      cli: "claude",
      runner: "server",
      cwd,
      repoDir: cwd,
      configHome: dir,
      boardDir: dir,
    },
    session: await backend.newSession(),
    newSession: true,
    prompt: "Do the thing.",
    instructions: "You are an engineer.",
    mcp: { url: `${url}/mcp`, token: "stl_turn" },
    limits: { timeoutMs: 20_000, maxTurns: 1 },
    statusSchema: { type: "object" },
  });
  const lines = /The (?:account|project)'s [a-z ]+\./g;
  return [...new Set(asked.flatMap((body) => body.match(lines) ?? []))].toSorted();
}

describe("a turn below the account's home", () => {
  const project = ["The project's instructions.", "The project's rule."];

  it("sends the project's instructions, and none its owner keeps for themselves", async () => {
    expect(await sent(path.join(dir, "account"))).toEqual(project);
  });

  it("does so in a home by a name with a pattern's signs in it, or behind a link", async () => {
    await mkdir(path.join(dir, "of (one) [two] {three}"));
    await symlink("of (one) [two] {three}", path.join(dir, "linked"));
    expect(await sent(path.join(dir, "linked"))).toEqual(project);
  });
});
