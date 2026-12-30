import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** The runner as it ships, from `pnpm build`. */
const PROGRAM = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const TOKEN = "stl_test-runner-token";
const OLD = "http://old.example:4700";
/** How long a program that should have exited may run before the test stops it. */
const EXIT_MS = 15_000;

type Answer = (request: IncomingMessage, response: ServerResponse) => void | Promise<void>;

let root: string;
let dataDir: string;
let credentials: string;
const cleanups: Array<() => unknown> = [];

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "stellaris-repoint-"));
  dataDir = path.join(root, "runner");
  credentials = path.join(dataDir, "credentials.json");
  await mkdir(path.join(root, "home"));
});

afterEach(async () => {
  for (const clean of cleanups.splice(0).toReversed()) {
    await clean();
  }
  await rm(root, { recursive: true, force: true });
});

async function save(serverUrl: string): Promise<void> {
  await mkdir(dataDir, { recursive: true });
  await writeFile(credentials, JSON.stringify({ serverUrl, name: "studio", token: TOKEN }), {
    mode: 0o600,
  });
}

async function saved(): Promise<unknown> {
  return JSON.parse(await readFile(credentials, "utf8"));
}

/** A server that answers as `answer` says and keeps what each request asked and carried. */
async function serve(answer: Answer): Promise<{
  url: string;
  asked: string[];
  tokens: string[];
  close: () => Promise<void>;
}> {
  const asked: string[] = [];
  const tokens: string[] = [];
  const server: Server = createServer((request, response) => {
    asked.push(`${request.method} ${request.url}`);
    tokens.push(request.headers.authorization ?? "none");
    request.resume();
    void answer(request, response);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const close = (): Promise<void> => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(() => resolve()));
  };
  cleanups.push(close);
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("the server listens on no port");
  }
  return { url: `http://127.0.0.1:${address.port}`, asked, tokens, close };
}

const json =
  (body: unknown, status = 200): Answer =>
  (_request, response) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  };
const board = json({ files: {} });

interface Running {
  readonly output: () => string;
  readonly ended: Promise<number | null>;
  readonly stop: () => Promise<void>;
}

/** Starts the built program with an environment of its own, so nothing of this machine's is used. */
function start(
  args: readonly string[],
  env: Record<string, string> = {},
  nodeArgs: readonly string[] = [],
): Running {
  const child = spawn(process.execPath, [...nodeArgs, PROGRAM, ...args], {
    cwd: root,
    env: {
      PATH: "/usr/bin:/bin",
      HOME: path.join(root, "home"),
      STELLARIS_CLIS: "codex",
      STELLARIS_RUNNER_DIR: dataDir,
      // Nothing listens there, so a program that starts a runner reaches no board.
      STELLARIS_SERVER_URL: "http://127.0.0.1:1",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8").on("data", (chunk: string) => (output += chunk));
  }
  const ended = once(child, "close").then(() => child.exitCode);
  const stop = async (): Promise<void> => {
    child.kill("SIGKILL");
    await ended;
  };
  cleanups.push(stop);
  return { output: () => output, ended, stop };
}

/** Runs `repoint` to its end; a program that does not exit is stopped, with no exit code. */
async function repoint(
  args: readonly string[],
  env?: Record<string, string>,
  nodeArgs?: readonly string[],
): Promise<{ code: number | null; output: string }> {
  const program = start(["repoint", ...args], env, nodeArgs);
  const timer = setTimeout(() => void program.stop(), EXIT_MS);
  const code = await program.ended;
  clearTimeout(timer);
  expect(program.output()).not.toContain(TOKEN);
  return { code, output: program.output() };
}

describe("stellaris-runner repoint", () => {
  it("points the saved credentials at a board that knows the runner, readable by its user alone", async () => {
    await save(OLD);
    const { url, asked, tokens } = await serve(board);
    const { code, output } = await repoint([`${url}/`]);
    expect(output).toBe(
      [
        `studio now points at ${url} (was ${OLD}).`,
        "The board there knows this runner.",
        `Restart it with STELLARIS_SERVER_URL=${url}.`,
        "",
      ].join("\n"),
    );
    expect(code).toBe(0);
    expect(await saved()).toEqual({ serverUrl: url, name: "studio", token: TOKEN });
    expect((await stat(credentials)).mode & 0o777).toBe(0o600);
    expect(asked).toEqual(["POST /runner/board/read"]);
    expect(tokens).toEqual([`Bearer ${TOKEN}`]);
  });

  it.each([
    ["a space before it", (url: string) => ` ${url}`],
    ["a carriage return after it", (url: string) => `${url}\r`],
    ["a slash and a line break after it", (url: string) => `${url}/\n`],
  ])("saves an address typed with %s as the runner's setting reads it", async (_what, typed) => {
    await save(OLD);
    const { url } = await serve(board);
    const { code, output } = await repoint([typed(url)]);
    expect(output).toContain(`Restart it with STELLARIS_SERVER_URL=${url}.\n`);
    expect(code).toBe(0);
    expect(await saved()).toEqual({ serverUrl: url, name: "studio", token: TOKEN });
  });

  it.each([
    ["a tab", (url: string) => url.replace("127.", "127.\t")],
    ["a control character", (url: string) => `\u0001${url}`],
    ["a zero-width space", (url: string) => url.replace("127.", "127.\u200b")],
  ])("refuses an address holding %s, which the request would leave out", async (_what, typed) => {
    await save(OLD);
    const { url, asked } = await serve(board);
    const { code, output } = await repoint([typed(url)]);
    expect(output).toContain("a character that does not show");
    expect(code).toBe(1);
    expect(await saved()).toMatchObject({ serverUrl: OLD });
    expect(asked).toEqual([]);
  });

  it("changes nothing, and sends no token, when only a trailing slash differs", async () => {
    const { url, asked } = await serve(board);
    await save(`${url}/`);
    const { code, output } = await repoint([url]);
    expect(output).toBe(`studio already points at ${url}; nothing changed.\n`);
    expect(code).toBe(0);
    expect(await saved()).toMatchObject({ serverUrl: `${url}/` });
    expect(asked).toEqual([]);
  });

  it("has nothing to do for a runner on STELLARIS_RUNNER_TOKEN", async () => {
    await save(OLD);
    const { url, asked } = await serve(board);
    const { code, output } = await repoint([url], { STELLARIS_RUNNER_TOKEN: TOKEN });
    expect(output).toContain("STELLARIS_RUNNER_TOKEN, so there is nothing to repoint");
    expect(code).toBe(0);
    expect(await saved()).toMatchObject({ serverUrl: OLD });
    expect(asked).toEqual([]);
  });

  it("says where it looked when nothing is saved", async () => {
    const { url, asked } = await serve(board);
    const { code, output } = await repoint([url]);
    expect(output).toContain(`no credentials are saved at ${credentials}`);
    expect(output).toContain("STELLARIS_RUNNER_DIR");
    expect(code).toBe(1);
    await expect(stat(dataDir)).rejects.toThrow("ENOENT");
    expect(asked).toEqual([]);
  });

  it.each([
    ["no scheme", "board.example", "must start with http:// or https://"],
    ["a host and port alone", "localhost:4700", "must start with http:// or https://"],
    ["another scheme", "ftp://board.example", "must start with http:// or https://"],
    ["a password", "https://user:hunter2@board.example", "must hold no user name or password"],
  ])("refuses an address with %s", async (_what, address, problem) => {
    await save(OLD);
    const { code, output } = await repoint([address]);
    expect(output).toContain(problem);
    expect(output).not.toContain("hunter2");
    expect(code).toBe(1);
    expect(await saved()).toMatchObject({ serverUrl: OLD });
  });

  it("asks for one address", async () => {
    await save(OLD);
    for (const args of [[], ["https://a.example", "https://b.example"]]) {
      const { code, output } = await repoint(args);
      expect(output).toBe("usage: stellaris-runner repoint <new address>\n");
      expect(code).toBe(1);
    }
    expect(await saved()).toMatchObject({ serverUrl: OLD });
  });

  it.each<[string, Answer, string]>([
    ["a board that refuses the token", json({ error: "UNAUTHORIZED" }, 401), "does not know this"],
    [
      "an address with no such route",
      json({ error: "NOT_FOUND" }, 404),
      "is not a Stellaris board",
    ],
    ["a page", (_q, response) => void response.end("<html>"), "is not a Stellaris board"],
    ["another service's JSON", json({ ok: true }), "is not a Stellaris board"],
  ])("refuses %s", async (_what, answer, problem) => {
    await save(OLD);
    const { url } = await serve(answer);
    const { code, output } = await repoint([url]);
    expect(output).toContain(problem);
    expect(code).toBe(1);
    expect(await saved()).toMatchObject({ serverUrl: OLD });
  });

  it("refuses an address that redirects, and sends the token no further", async () => {
    await save(OLD);
    const target = await serve(board);
    const { url } = await serve((request, response) => {
      response.writeHead(307, { location: `${target.url}${request.url}?state=1` });
      response.end();
    });
    const { code, output } = await repoint([url]);
    expect(output).toContain(`${url} redirects to ${target.url}/runner/board/read;`);
    expect(code).toBe(1);
    expect(await saved()).toMatchObject({ serverUrl: OLD });
    expect(target.asked).toEqual([]);
  });

  it.each<[string, Answer | null, string]>([
    ["answers 502", json({}, 502), "it answered 502"],
    ["answers 429", json({}, 429), "it answered 429"],
    ["does not listen", null, "ECONNREFUSED"],
  ])("saves with a warning when the new address %s", async (_what, answer, reason) => {
    await save(OLD);
    const { url, close } = await serve(answer ?? board);
    if (answer === null) {
      await close();
    }
    const { code, output } = await repoint([url]);
    expect(output).toContain("Warning: the board there could not be asked");
    expect(output).toContain(reason);
    expect(code).toBe(0);
    expect(await saved()).toEqual({ serverUrl: url, name: "studio", token: TOKEN });
  });

  it("refuses another account's file, which the runner could not read once written again", async () => {
    await save(OLD);
    const { url, asked } = await serve(board);
    const asAnother = "data:text/javascript,process.getuid=()=>-1";
    const { code, output } = await repoint([url], {}, ["--import", asAnother]);
    expect(output).toContain("belongs to another account");
    expect(code).toBe(1);
    expect(await saved()).toMatchObject({ serverUrl: OLD });
    expect(asked).toEqual([]);
  });

  it.each([
    ["cut short", `{"serverUrl": "${OLD}", "name": "studio", "token": "${TOKEN}`],
    ["with its token unquoted", `{"token": ${TOKEN}, "name": "studio", "serverUrl": "${OLD}"}`],
    [
      "with a line break in its token",
      JSON.stringify({ serverUrl: OLD, name: "studio", token: `${TOKEN}\n${TOKEN}` }),
    ],
  ])("refuses a file %s, quoting none of it", async (_what, content) => {
    await mkdir(dataDir);
    await writeFile(credentials, content);
    const { url, asked } = await serve(board);
    const { code, output } = await repoint([url]);
    expect(output).toContain(`${credentials} is damaged`);
    expect(output).not.toContain("stl_");
    expect(code).toBe(1);
    expect(await readFile(credentials, "utf8")).toBe(content);
    expect(asked).toEqual([]);
  });

  it("leaves what was saved while it asked", async () => {
    await save(OLD);
    const { url } = await serve(async (request, response) => {
      await save("http://third.example");
      await board(request, response);
    });
    const { code, output } = await repoint([url]);
    expect(output).toContain("changed meanwhile");
    expect(code).toBe(1);
    expect(await saved()).toMatchObject({ serverUrl: "http://third.example" });
  });
});

describe("stellaris-runner", () => {
  it("refuses a word it does not know instead of starting a runner, without repeating it", async () => {
    const program = start(["repiont", TOKEN]);
    const timer = setTimeout(() => void program.stop(), EXIT_MS);
    const code = await program.ended;
    clearTimeout(timer);
    expect(program.output()).toContain("stellaris-runner takes only repoint <new address>");
    expect(program.output()).not.toContain(TOKEN);
    expect(code).toBe(1);
  });

  it("says beside the code to approve that its saved credentials are for another address", async () => {
    await save(OLD);
    const { url, tokens } = await serve((request, response) =>
      json(
        request.url === "/runner/enroll"
          ? {
              deviceCode: "device",
              userCode: "BCDF-GHJK",
              expiresAt: "2026-10-05T10:10:00.000Z",
              intervalMs: 50,
            }
          : { status: "pending" },
      )(request, response),
    );
    const inTerminal = "data:text/javascript,process.stderr.isTTY=true";
    const program = start([], { STELLARIS_SERVER_URL: url }, ["--import", inTerminal]);
    await vi.waitFor(() => expect(program.output()).toContain("approve the code"), EXIT_MS);
    expect(program.output()).toContain(`enrolled as studio at ${OLD}, not at ${url}`);
    expect(program.output()).toContain("If this is another board, approve this runner there:");
    expect(program.output()).not.toContain("not enrolled yet");
    expect(program.output()).toContain(`stellaris-runner repoint ${url}`);
    expect(await saved()).toMatchObject({ serverUrl: OLD });
    expect(new Set(tokens)).toEqual(new Set(["none"]));
  });

  // Each holds the runner's first hello while `repoint` changes the file, as it may beside a start.
  it.each<[string, Answer, string]>([
    ["learns a new name", json({ name: "renamed", version: "0.0.0" }), "runner started"],
    ["is refused", json({ error: "UNAUTHORIZED" }, 401), "enrolling again"],
  ])("keeps an address saved during a start that %s", async (_what, hello, done) => {
    const { promise: arrived, resolve: arrive } = Promise.withResolvers<void>();
    const { promise: release, resolve: go } = Promise.withResolvers<void>();
    const { url } = await serve(async (request, response) => {
      if (request.url === "/runner/hello") {
        arrive();
        await release;
        await hello(request, response);
      } else if (request.url === "/runner/stream") {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write(": attached\n\n");
      } else {
        await json({}, request.url?.startsWith("/runner/enroll") === true ? 503 : 200)(
          request,
          response,
        );
      }
    });
    await save(url);
    const program = start([], { STELLARIS_SERVER_URL: url });
    await arrived;
    await save("http://new.example");
    go();
    await vi.waitFor(() => expect(program.output()).toContain(done), EXIT_MS);
    // What follows the file's change in either start: the runner is up, or asks to be enrolled.
    await vi.waitFor(
      () => expect(program.output()).toMatch(/runner started|could not reach the server to enroll/),
      EXIT_MS,
    );
    expect(await saved()).toEqual({
      serverUrl: "http://new.example",
      name: "studio",
      token: TOKEN,
    });
  });
});
