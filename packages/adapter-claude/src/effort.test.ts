import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { ClaudeAgentBackend } from "./index.js";

const RequestSchema = z.object({
  model: z.string(),
  tools: z.array(z.unknown()).optional(),
  output_config: z.object({ effort: z.string().optional() }).optional(),
});

/** Points every address but 127.0.0.1 at a proxy where nothing listens, in both cases of each name. */
const FENCE = Object.fromEntries(
  ["https_proxy", "http_proxy", "all_proxy"]
    .flatMap((name) => [name, name.toUpperCase()])
    .map((name) => [name, "http://127.0.0.1:9"])
    .concat([
      ["no_proxy", "127.0.0.1"],
      ["NO_PROXY", "127.0.0.1"],
    ]),
);

describe("the effort the Claude Code the SDK ships runs unset", () => {
  /** The effort each model's turns asked the service for, by the model on the wire. */
  const sent = new Map<string, Set<string | undefined>>();
  let modelCalls = 0;
  let api: Server;
  let url: string;
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "stellaris-claude-effort-"));
    sent.clear();
    modelCalls = 0;
    // The model's API refuses every message, so each turn ends at its first request.
    api = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => {
        body += String(chunk);
      });
      request.on("end", () => {
        if (request.method === "GET") {
          response.writeHead(200, { "content-type": "application/json" }).end('{"data":[]}');
          return;
        }
        if (!(request.url ?? "").startsWith("/v1/messages")) {
          // The board's endpoint, which a turn does without here.
          response.writeHead(401).end();
          return;
        }
        modelCalls += 1;
        const message = RequestSchema.parse(JSON.parse(body));
        // The CLI's side requests, such as a title's, offer no tools.
        if ((message.tools ?? []).length > 0) {
          const efforts = sent.get(message.model) ?? new Set();
          sent.set(message.model, efforts.add(message.output_config?.effort));
        }
        response
          .writeHead(400, { "content-type": "application/json" })
          .end('{"type":"error","error":{"type":"invalid_request_error","message":"stub"}}');
      });
    });
    api.listen(0, "127.0.0.1");
    await once(api, "listening");
    const address = api.address();
    if (address === null || typeof address === "string") {
      throw new Error("the stub server has no port");
    }
    url = `http://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    api.close();
    await rm(dir, { recursive: true, force: true });
  });

  /** A backend with a home of its own, so its CLI reads no login of the machine's. */
  async function backendIn(name: string): Promise<{ backend: ClaudeAgentBackend; home: string }> {
    const home = path.join(dir, name);
    await mkdir(home);
    const backend = new ClaudeAgentBackend({
      env: {
        ...FENCE,
        HOME: home,
        CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
        ANTHROPIC_BASE_URL: url,
        ANTHROPIC_API_KEY: "sk-ant-stub",
        ANTHROPIC_AUTH_TOKEN: undefined,
        // An alias on an older model, whose unset effort differs from the newest ones', and a
        // model listed by its id, as a login's are, which `setModel` checks with a model call.
        ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-opus-4-7",
        ANTHROPIC_MODEL: "claude-opus-4-6",
        DISABLE_AUTOUPDATER: "1",
        DISABLE_TELEMETRY: "1",
        DISABLE_ERROR_REPORTING: "1",
      },
    });
    return { backend, home };
  }

  it("is the default the model list names, model by model, and asking makes no model call", async () => {
    const listed = await (await backendIn("list")).backend.listModels();
    expect(modelCalls).toBe(0);
    expect(listed.map((model) => model.id)).toEqual(
      expect.arrayContaining(["opus", "sonnet", "claude-opus-4-6"]),
    );

    const ran = await Promise.all(
      listed.map(async ({ id }) => {
        const { backend, home } = await backendIn(id);
        const result = await backend.runTurn({
          spec: {
            agent: "eng-1",
            project: "demo",
            cli: "claude",
            runner: "server",
            model: id,
            cwd: home,
            repoDir: home,
            configHome: home,
            boardDir: home,
          },
          session: randomUUID(),
          newSession: true,
          prompt: "Digest.",
          instructions: "# eng-1",
          mcp: { url: `${url}/mcp`, token: "stl_turn_token_of_this_test" },
          limits: { timeoutMs: 25_000, maxTurns: 2 },
          statusSchema: { type: "object" },
        });
        return { id, model: result.model };
      }),
    );

    const unset = ran.map(({ id, model }) => [id, [...(sent.get(model ?? "") ?? [])]]);
    expect(unset).toEqual(listed.map((model) => [model.id, [model.defaultEffort]]));
    // Were every model's the same, a list that gave them all one answer would pass.
    expect(new Set(listed.map((model) => model.defaultEffort)).size).toBeGreaterThan(1);
  });
});
