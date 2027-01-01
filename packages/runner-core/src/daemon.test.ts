import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { execa } from "execa";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CliSetupCheck } from "./cli-setup.js";
import { RunnerHttpError } from "./client.js";
import { EventSender, createRunner, persist } from "./daemon.js";
import { GitIdentityCheck } from "./git-identity.js";
import type { AgentBackend, CliSetupGap } from "./types.js";

/** How long a test waits for a runner to have connected again; it retries after 5 ms, doubling. */
const RECONNECT_WAIT_MS = 10_000;

const ROOT = path.resolve(import.meta.dirname, "../../..");

/**
 * A server for one runner, as one sees it once the user removed the runner: it welcomes the first
 * hello, opens a stream that carries `frames` and ends, and refuses every later hello with a 401.
 * Each hello's status is kept in order.
 */
function removingServer(frames: readonly string[]): { fetch: typeof fetch; hellos: number[] } {
  const hellos: number[] = [];
  const serve: typeof fetch = (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === "/runner/hello") {
      hellos.push(hellos.length === 0 ? 200 : 401);
      return Promise.resolve(
        hellos.length === 1
          ? Response.json({ name: "pod", version: "test" })
          : Response.json({ error: "UNAUTHORIZED" }, { status: 401 }),
      );
    }
    if (url.pathname === "/runner/stream") {
      return Promise.resolve(new Response(frames.join(""), { status: 200 }));
    }
    return Promise.resolve(Response.json({ ok: true }));
  };
  return { fetch: serve, hellos };
}

/**
 * A server for one runner that ends its first stream at once, so the runner says hello again, and
 * keeps each later one open until the runner lets it go, as a live server's keepalives do. A
 * request whose signal has aborted fails as fetch fails it, and is not kept. What `held` names once
 * `streams` streams have opened, a request's path or the git identity check before a hello, waits:
 * "late" until `answer`, and is answered then, as by a server whose answer was on its way, and
 * "never" until the runner gives it up, failing as fetch fails it. `close` lets everything go,
 * failing what was never answered as a dropped connection would.
 */
function reconnectingServer(held: {
  readonly wait: string;
  readonly streams: number;
  readonly answers: "late" | "never";
}) {
  const paths: string[] = [];
  const reached = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  const closing = Promise.withResolvers<void>();
  const open = new Set<ReadableStreamDefaultController<Uint8Array>>();
  let streams = 0;
  let holding = true;
  let closed = false;
  const hold = async (what: string, signal: AbortSignal | null): Promise<void> => {
    if (!holding || what !== held.wait || streams !== held.streams) {
      return;
    }
    holding = false;
    reached.resolve();
    if (held.answers === "late") {
      return answer.promise;
    }
    const given = Promise.withResolvers<never>();
    signal?.addEventListener("abort", () => given.reject(signal.reason), { once: true });
    await Promise.race([
      closing.promise.then(() => Promise.reject(new TypeError("fetch failed"))),
      given.promise,
    ]);
  };
  const serve: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const signal = init?.signal ?? null;
    signal?.throwIfAborted();
    paths.push(url.pathname);
    await hold(url.pathname, signal);
    if (url.pathname === "/runner/hello") {
      return Response.json({ name: "pod", version: "test" });
    }
    if (url.pathname !== "/runner/stream") {
      return Response.json({ ok: true });
    }
    streams += 1;
    if (streams === 1 || closed) {
      return new Response(": attached\n\n");
    }
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(": attached\n\n"));
        open.add(controller);
        signal?.addEventListener(
          "abort",
          () => {
            if (open.delete(controller)) {
              controller.error(signal.reason);
            }
          },
          { once: true },
        );
      },
    });
    return new Response(body);
  };
  return {
    fetch: serve,
    gitIdentity: async (): Promise<[]> => {
      await hold("git identity", null);
      return [];
    },
    paths,
    reached: reached.promise,
    answer: () => answer.resolve(),
    close: () => {
      closed = true;
      answer.resolve();
      closing.resolve();
      for (const controller of open) {
        controller.close();
      }
      open.clear();
    },
  };
}

/** What a hello or a report says the CLIs lack, or undefined when it does not say. */
function gapsIn(init: RequestInit | undefined): unknown {
  const body: unknown = JSON.parse(typeof init?.body === "string" ? init.body : "{}");
  return typeof body === "object" && body !== null && "cliGaps" in body ? body.cliGaps : undefined;
}

/**
 * A server whose first `before` hellos fail as fetch fails them, before they reach it; then it
 * welcomes a hello, ends that first stream at once, as a server that restarts does, fails the next
 * `after` hellos the same way, and welcomes each hello after them, keeping each later stream open
 * until the runner lets it go. It keeps each hello's `cliGaps`, null for one that failed.
 */
function flakyServer(before: number, after: number) {
  const gaps: unknown[] = [];
  const left = [before, after];
  let streams = 0;
  const serve: typeof fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const signal = init?.signal ?? null;
    if (signal?.aborted === true) {
      return Promise.reject(signal.reason);
    }
    if (url.pathname === "/runner/hello") {
      const failing = left[streams] ?? 0;
      if (failing > 0) {
        left[streams] = failing - 1;
        gaps.push(null);
        return Promise.reject(new TypeError("fetch failed"));
      }
      gaps.push(gapsIn(init));
      return Promise.resolve(Response.json({ name: "pod", version: "test" }));
    }
    if (url.pathname !== "/runner/stream") {
      return Promise.resolve(Response.json({ ok: true }));
    }
    streams += 1;
    if (streams === 1) {
      return Promise.resolve(new Response(": attached\n\n"));
    }
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(": attached\n\n"));
        signal?.addEventListener("abort", () => controller.error(signal.reason), { once: true });
      },
    });
    return Promise.resolve(new Response(body));
  };
  return {
    fetch: serve,
    gaps,
    get streams() {
      return streams;
    },
  };
}

/**
 * A server for one runner that keeps each stream open until `cut` ends it or the runner lets it go,
 * and whose welcome says it takes reports of what the CLIs lack when `takesReports` is set. It
 * keeps what each hello and each report said, and fails the first `failing` reports as fetch does.
 */
function gapServer({
  takesReports,
  failing = 0,
}: {
  readonly takesReports: boolean;
  readonly failing?: number;
}) {
  const hellos: unknown[] = [];
  const reports: unknown[] = [];
  let left = failing;
  let cut: (() => void) | undefined;
  const serve: typeof fetch = (input, init) => {
    const { pathname } = new URL(input instanceof Request ? input.url : String(input));
    const signal = init?.signal ?? null;
    if (signal?.aborted === true) {
      return Promise.reject(signal.reason);
    }
    if (pathname === "/runner/hello") {
      hellos.push(gapsIn(init));
      const welcome = { name: "pod", version: "test" };
      return Promise.resolve(
        Response.json(takesReports ? { ...welcome, cliGapReports: true } : welcome),
      );
    }
    if (pathname === "/runner/cli-gaps") {
      if (!takesReports) {
        return Promise.resolve(Response.json({ error: "NOT_FOUND" }, { status: 404 }));
      }
      if (left > 0) {
        left -= 1;
        return Promise.reject(new TypeError("fetch failed"));
      }
      reports.push(gapsIn(init));
    }
    if (pathname !== "/runner/stream") {
      return Promise.resolve(Response.json({ ok: true }));
    }
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(": attached\n\n"));
        const ended = (): void => controller.error(signal?.reason);
        signal?.addEventListener("abort", ended, { once: true });
        cut = () => {
          signal?.removeEventListener("abort", ended);
          controller.close();
        };
      },
    });
    return Promise.resolve(new Response(body));
  };
  return { fetch: serve, hellos, reports, cut: () => cut?.() };
}

/** A runner on `serve` that tries again after 20 ms, doubling, and keeps what it warns of. */
function runnerOn(
  dir: string,
  serve: typeof fetch,
  gitIdentity: () => Promise<[]> = () => Promise.resolve([]),
) {
  const warnings: string[] = [];
  const log = {
    info() {},
    warn(_context: object, message: string) {
      warnings.push(message);
    },
    error(_context: object, message: string) {
      warnings.push(message);
    },
  };
  const runner = createRunner({
    serverUrl: "http://server",
    token: "test",
    dataDir: dir,
    backends: {},
    version: "test",
    slots: 1,
    retryMs: 20,
    fetch: serve,
    log,
    gitIdentity: new GitIdentityCheck(log, gitIdentity),
  });
  return { runner, warnings };
}

describe("RunnerDaemon", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "stellaris-daemon-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("posts a turn's steps again while the server is out of reach, in order, and stops when refused", async () => {
    const posted: string[][] = [];
    let failures = 2;
    const warnings: string[] = [];
    const log = {
      info() {},
      warn(_context: object, message: string) {
        warnings.push(message);
      },
      error(_context: object, message: string) {
        warnings.push(message);
      },
    };
    const sender = new EventSender(
      (entries) => {
        if (failures > 0) {
          failures -= 1;
          return Promise.reject(new TypeError("fetch failed"));
        }
        posted.push(entries.map((entry) => (entry.event.type === "text" ? entry.event.delta : "")));
        return Promise.resolve();
      },
      log,
      { retryMs: 5, forMs: 1_000 },
    );
    sender.push({ type: "text", delta: "one" });
    await sender.flush();
    sender.push({ type: "text", delta: "two" });
    await sender.flush();
    expect(posted).toEqual([["one"], ["two"]]);
    expect(warnings).toEqual(["could not post a turn's steps", "could not post a turn's steps"]);

    // A refusal, as for a turn the server has already ended, is not tried again.
    let calls = 0;
    const refused = await persist(
      () => {
        calls += 1;
        return Promise.reject(new RunnerHttpError(404, "no such turn"));
      },
      { retryMs: 5, forMs: 1_000 },
      () => undefined,
    );
    expect(refused).toBeNull();
    expect(calls).toBe(1);
  });

  it("stops when the server says the user removed it, and asks no more", async () => {
    const server = removingServer([
      ": attached\n\n",
      `event: removed\ndata: ${JSON.stringify({ type: "removed" })}\n\n`,
    ]);
    const { runner, warnings } = runnerOn(dir, server.fetch);
    await runner.start();
    await runner.removed;
    // Asking again would have come after 20 ms, then 40 and 80.
    await wait(300);
    expect(server.hellos).toEqual([200]);
    expect(warnings).toEqual(["the board removed this runner; stopping"]);
    await runner.stop();
  });

  it("keeps asking after a 401 once its stream had opened, with no word that it was removed", async () => {
    const server = removingServer([": attached\n\n"]);
    const { runner, warnings } = runnerOn(dir, server.fetch);
    await runner.start();
    // As from a server restored from an older copy, which may know the token again.
    await expect.poll(() => server.hellos.length).toBeGreaterThanOrEqual(4);
    expect(server.hellos.slice(0, 4)).toEqual([200, 401, 401, 401]);
    expect(warnings.slice(0, 3)).toEqual(Array(3).fill("runner connection failed"));
    expect(await Promise.race([runner.removed.then(() => true), wait(0, false)])).toBe(false);
    // A second stop, as a signal's during a removal's, waits for the one under way.
    const stopping = runner.stop();
    expect(runner.stop()).toBe(stopping);
    await stopping;
  });

  // A stop that comes before a stream opens, whatever the runner waits on then, opens none and
  // ends. Once the first stream has ended the runner says hello again; a stop before the first
  // stream opened ends `start`'s wait too.
  it.each([
    { during: "the git check before a hello again", wait: "git identity", answers: "late" },
    { during: "a hello again, answered late", wait: "/runner/hello", answers: "late" },
    { during: "a hello again, never answered", wait: "/runner/hello", answers: "never" },
    { during: "the warm report, answered late", wait: "/runner/warm", answers: "late" },
    { during: "the warm report, never answered", wait: "/runner/warm", answers: "never" },
    {
      during: "the first hello, never answered",
      wait: "/runner/hello",
      answers: "never",
      first: true,
    },
  ] as const)("opens no stream and stops when stopped during $during", async (held) => {
    const server = reconnectingServer({ ...held, streams: "first" in held ? 0 : 1 });
    const { runner } = runnerOn(dir, server.fetch, server.gitIdentity);
    const starting = runner.start();
    await server.reached;
    const asked = server.paths.length;
    const stopping = runner.stop();
    server.answer();
    try {
      const ended = Promise.all([starting, stopping]).then(() => "stopped");
      const stop = await Promise.race([ended, wait(5_000, "still stopping")]);
      const streams = server.paths.slice(asked).filter((each) => each === "/runner/stream");
      expect({ stop, streams: streams.length }).toEqual({ stop: "stopped", streams: 0 });
    } finally {
      server.close();
      await stopping;
    }
  });

  it("sends startup's answer of the CLIs' check for every hello that never got through, and checks again only once for a connection that dropped, however many hellos fail after it", async () => {
    const answers: (CliSetupGap | null)[] = [
      { gap: "signed_out", detail: "agy has no sign-in", fix: "sign it in" },
      null,
    ];
    let checks = 0;
    const agy: AgentBackend = {
      kind: "antigravity",
      newSession: () => Promise.resolve("session-1"),
      runTurn: () => Promise.reject(new Error("no turns here")),
      checkSetup: () => {
        checks += 1;
        return Promise.resolve(answers[checks - 1] ?? null);
      },
    };
    const log = { info() {}, warn() {}, error() {} };
    // As `apps/runner` checks at startup, before any hello.
    const cliSetup = new CliSetupCheck(log, { antigravity: agy });
    await cliSetup.check();
    const server = flakyServer(3, 3);
    const runner = createRunner({
      serverUrl: "http://server",
      token: "test",
      dataDir: dir,
      backends: { antigravity: agy },
      version: "test",
      slots: 1,
      retryMs: 5,
      fetch: server.fetch,
      log,
      gitIdentity: new GitIdentityCheck(log, () => Promise.resolve([])),
      cliSetup,
    });
    const started = runner.start();
    try {
      await vi.waitFor(() => expect(server.streams).toBe(2), RECONNECT_WAIT_MS);
      // Three hellos failed and the fourth got through with startup's answer, all from one check.
      // Its stream dropped, so the fifth checked again; it and the next two failed, as while a
      // server restarts, and the eighth got through with what that one check found.
      expect(server.gaps).toEqual([
        null,
        null,
        null,
        { antigravity: "signed_out" },
        null,
        null,
        null,
        {},
      ]);
      expect(checks).toBe(2);
    } finally {
      await runner.stop();
      await started;
    }
  });

  /** A runner offering a CLI signed out until the test says otherwise, checked again every 20 ms. */
  function signedOutRunner(serve: typeof fetch) {
    const state = { signedIn: false, checks: 0 };
    const agy: AgentBackend = {
      kind: "antigravity",
      newSession: () => Promise.resolve("session-1"),
      runTurn: () => Promise.reject(new Error("no turns here")),
      checkSetup: () => {
        state.checks += 1;
        return Promise.resolve(
          state.signedIn
            ? null
            : { gap: "signed_out", detail: "agy has no sign-in", fix: "sign it in" },
        );
      },
    };
    const warnings: string[] = [];
    const warn = (_context: object, message: string) => void warnings.push(message);
    const log = { info() {}, warn, error: warn };
    const runner = createRunner({
      serverUrl: "http://server",
      token: "test",
      dataDir: dir,
      backends: { antigravity: agy },
      version: "test",
      slots: 1,
      retryMs: 5,
      cliRecheckMs: 20,
      fetch: serve,
      log,
      gitIdentity: new GitIdentityCheck(log, () => Promise.resolve([])),
    });
    return { runner, state, warnings };
  }

  it("tells the server of a sign-in found while connected, again until the server hears", async () => {
    const server = gapServer({ takesReports: true, failing: 2 });
    const { runner, state, warnings } = signedOutRunner(server.fetch);
    await runner.start();
    try {
      await vi.waitFor(() => expect(state.checks).toBeGreaterThanOrEqual(3), RECONNECT_WAIT_MS);
      expect(server.reports).toEqual([]);
      state.signedIn = true;
      await vi.waitFor(() => expect(server.reports).toEqual([{}]), RECONNECT_WAIT_MS);
      expect(server.hellos).toEqual([{ antigravity: "signed_out" }]);
      expect(warnings.slice(1)).toEqual(Array(2).fill("could not report what the CLIs lack"));
      // Signed in, it is checked no more.
      const { checks } = state;
      await wait(200);
      expect(state.checks).toBe(checks);
      expect(server.reports).toHaveLength(1);
    } finally {
      await runner.stop();
    }
  });

  it("checks and reports nothing between hellos to a server that takes no report", async () => {
    const server = gapServer({ takesReports: false });
    const { runner, state, warnings } = signedOutRunner(server.fetch);
    await runner.start();
    try {
      state.signedIn = true;
      await wait(300);
      expect(state.checks).toBe(1);
      // The next hello says it, once the connection has dropped.
      server.cut();
      await vi.waitFor(() => expect(server.hellos).toHaveLength(2), RECONNECT_WAIT_MS);
      expect(server.hellos).toEqual([{ antigravity: "signed_out" }, {}]);
      expect(warnings).toHaveLength(1);
    } finally {
      await runner.stop();
    }
  });

  // Inside the test process something always holds the event loop, so only a process of its own
  // shows whether the runner stays up between attempts.
  it("stays up and keeps trying while the server is unreachable", async () => {
    const script = [
      `import { createRunner } from ${JSON.stringify(path.join(import.meta.dirname, "daemon.ts"))};`,
      "const runner = createRunner({",
      '  serverUrl: "http://127.0.0.1:9",',
      '  token: "test",',
      `  dataDir: ${JSON.stringify(dir)},`,
      "  backends: {},",
      '  version: "test",',
      "  slots: 1,",
      "  retryMs: 20,",
      "});",
      "void runner.start();",
    ].join("\n");
    const child = execa(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "--eval", script],
      { cwd: ROOT, reject: false },
    );
    const exited = await Promise.race([child.then((result) => result), wait(1_500, null)]);
    child.kill();
    await child;
    expect(exited?.stderr ?? "").toBe("");
    expect(exited).toBeNull();
  });
});
