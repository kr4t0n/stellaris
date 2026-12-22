import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Board } from "@stellaris/board-core";
import { createRunner, ZERO_USAGE, type AgentBackend } from "@stellaris/runner-core";
import {
  RUNNER_PROTOCOL,
  TurnDispatchSchema,
  type RunnerHello,
  type RunnerMessage,
  type TurnDispatch,
} from "@stellaris/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  JOB_ARRIVAL_WAIT,
  RECONNECT_WAIT,
  startTestSociety,
  TURN_START_WAIT,
  type TestSociety,
} from "./testing/harness.js";
import { addWorkRoles, USER } from "./testing/scripted-backend.js";

/** A turn the user asks of `agent` in `project`. */
function dispatch(agent: string, project: string): TurnDispatch {
  return TurnDispatchSchema.parse({
    agent,
    project,
    trigger: { kind: "manual", fromUser: false, reason: "work" },
    priority: 1,
  });
}

/** A backend whose turns end once `gate` resolves, counting those that reached it. */
function held(gate: Promise<void>, started: { count: number }): AgentBackend {
  return {
    kind: "claude",
    newSession: () => Promise.resolve("session-1"),
    runTurn: async () => {
      started.count += 1;
      await gate;
      return {
        events: [],
        finalText: "done",
        usage: ZERO_USAGE,
        costUsd: 0,
        status: {
          summary: "done",
          claimsHeld: [],
          blockedOn: [],
          needsUserDecision: false,
          memoryUpdated: false,
        },
        exitReason: "completed",
      };
    },
  };
}

/** The turn a message to a runner sends, or nothing. */
function turnOf(message: RunnerMessage | undefined): string {
  return message?.type === "turn" ? message.job.turnId : "";
}

function urlOf(input: Parameters<typeof fetch>[0]): URL {
  return new URL(input instanceof Request ? input.url : String(input));
}

/**
 * A runner's way to the server that the test can cut: `cut` ends the event stream, so the runner
 * says hello again, and `kill` every request on its way and every one after, as the end of the
 * runner's process does.
 * With `failCopy`, every request for the board's whole copy fails, so the runner's sync reports a
 * failure and tries again.
 */
function cuttable(options: { failCopy?: boolean } = {}): {
  fetch: typeof fetch;
  cut: () => void;
  kill: () => void;
} {
  const streams = new Set<AbortController>();
  const requests = new Set<AbortController>();
  let killed = false;
  return {
    fetch: (input, init) => {
      const route = urlOf(input).pathname;
      if (killed || (options.failCopy === true && route === "/runner/board/stream")) {
        return Promise.reject(new TypeError("fetch failed"));
      }
      const cut = new AbortController();
      (route === "/runner/stream" ? streams : requests).add(cut);
      const signal = init?.signal ?? null;
      return fetch(input, {
        ...init,
        signal: signal === null ? cut.signal : AbortSignal.any([signal, cut.signal]),
      });
    },
    cut: () => {
      for (const stream of streams) {
        stream.abort();
      }
      streams.clear();
    },
    kill: () => {
      killed = true;
      for (const each of [...streams, ...requests]) {
        each.abort();
      }
      streams.clear();
      requests.clear();
    },
  };
}

const OLD = "0.5.3";
const NEW = "0.5.4";

describe("a runner's hello that lands after its next process's", () => {
  let dir: string;
  let society: TestSociety | null = null;
  const cleanups: Array<() => Promise<void>> = [];

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "stellaris-late-hello-"));
  });

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).toReversed()) {
      await cleanup();
    }
    vi.restoreAllMocks();
    await society?.stop();
    society = null;
    await rm(dir, { recursive: true, force: true });
  });

  /**
   * A society whose project `lab` lives on runner `laptop`, which the test starts as one
   * process after another, with turns that end once `gate` resolves.
   */
  async function restartable() {
    const { board } = await Board.init(path.join(dir, "data"), { name: "restart" });
    await addWorkRoles(board);
    await board.addProject(USER, { slug: "lab" });
    await board.addAgent(USER, {
      name: "eng-1",
      role: "engineer",
      cli: "claude",
      memberships: ["lab"],
    });
    const gate = Promise.withResolvers<void>();
    const started = { count: 0 };
    const running = await startTestSociety({
      board,
      runnerName: "pod",
      backends: () => ({ claude: held(gate.promise, started) }),
    });
    society = running;
    const { hub, host } = running;
    const { token } = await board.addRunner(USER, "laptop");
    await board.placeProject("lab", "laptop");
    // One machine's runner, restarted: the same token and data directory, a newer version.
    const launch = (version: string, fetcher?: typeof fetch) =>
      createRunner({
        serverUrl: running.url,
        token,
        dataDir: path.join(dir, "laptop"),
        backends: { claude: held(gate.promise, started) },
        version,
        slots: null,
        retryMs: 50,
        fetchIntervalMs: 0,
        ...(fetcher === undefined ? {} : { fetch: fetcher }),
      });
    const synced = (version: string) =>
      vi.waitFor(async () => {
        const record = await board.readRunner("laptop");
        expect(record).toMatchObject({ version, status: "connected", sync: { phase: "done" } });
        expect(hub.syncing).toEqual([]);
      }, RECONNECT_WAIT);
    return { board, running, hub, host, gate, started, launch, synced };
  }

  it.each([
    ["before the hub takes it", "register"],
    ["at its write to the runner's record", "write"],
  ] as const)(
    "writes nothing when the old process's hello is held %s until the new one has synced and runs a turn",
    async (_where, at) => {
      const { board, running, hub, host, gate, started, launch, synced } = await restartable();
      // The old process's hello, once armed, is held where the test says, until it lets it go.
      let armed = false;
      const caught = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const landed = Promise.withResolvers<unknown>();
      const register = hub.register.bind(hub);
      vi.spyOn(hub, "register").mockImplementation((...args) => {
        const [, hello] = args;
        if (!armed || hello.version !== OLD) {
          return register(...args);
        }
        const call = (async () => {
          if (at === "register") {
            armed = false;
            caught.resolve();
            await release.promise;
          }
          return register(...args);
        })();
        call.then(landed.resolve, landed.reject);
        return call;
      });
      const markRunner = board.markRunner.bind(board);
      vi.spyOn(board, "markRunner").mockImplementation(async (...args) => {
        const [, patch] = args;
        if (at === "write" && armed && patch.version === OLD) {
          armed = false;
          caught.resolve();
          await release.promise;
        }
        return markRunner(...args);
      });

      const network = cuttable();
      const old = launch(OLD, network.fetch);
      await old.start();
      await synced(OLD);
      // Its stream drops, so it says hello again, and the server holds that hello. Then the old
      // process stops, giving the hello up on its side, and the new one starts in its place.
      armed = true;
      network.cut();
      await caught.promise;
      await old.stop();
      const fresh = launch(NEW);
      cleanups.push(async () => {
        gate.resolve();
        release.resolve();
        await fresh.stop();
      });
      await fresh.start();
      await synced(NEW);
      // The new process takes a turn, and has acknowledged it, before the old hello lands.
      const first = running.run(dispatch("eng-1", "lab"));
      await vi.waitFor(() => expect(started.count).toBe(1), TURN_START_WAIT);
      expect(hub.unacknowledged("laptop")).toEqual([]);

      release.resolve();
      await landed.promise;
      const record = await board.readRunner("laptop");
      expect({
        version: record.version,
        status: record.status,
        sync: record.sync?.phase,
        syncing: hub.syncing,
        inFlight: host.turnsOn("laptop").length,
      }).toEqual({ version: NEW, status: "connected", sync: "done", syncing: [], inFlight: 1 });

      gate.resolve();
      expect(await first).toMatchObject({ exitReason: "completed" });
      expect(await running.run(dispatch("eng-1", "lab"))).toMatchObject({
        runner: "laptop",
        exitReason: "completed",
      });
    },
  );

  it("writes nothing from the old process's sync report that lands after the new one has synced", async () => {
    const { board, running, hub, gate, launch, synced } = await restartable();
    // The old process's first copy fails, and the server holds the failure's report at its write
    // until the test lets it go.
    let armed = true;
    const caught = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const landed = Promise.withResolvers<void>();
    const recordRunnerSync = board.recordRunnerSync.bind(board);
    vi.spyOn(board, "recordRunnerSync").mockImplementation(async (...args) => {
      const [, report] = args;
      if (armed && report.error !== undefined) {
        armed = false;
        caught.resolve();
        await release.promise;
      }
      return recordRunnerSync(...args);
    });
    let tracked = false;
    const boardSync = hub.boardSync.bind(hub);
    vi.spyOn(hub, "boardSync").mockImplementation((...args) => {
      const call = boardSync(...args);
      const [, report] = args;
      if (!tracked && report.error !== undefined) {
        tracked = true;
        call.then(landed.resolve, landed.resolve);
      }
      return call;
    });

    const network = cuttable({ failCopy: true });
    const old = launch(OLD, network.fetch);
    await old.start();
    await caught.promise;
    // The old process ends while the server holds its report, which the server can still write: a
    // kill, or a connection cut on its way, leaves the request with the server.
    network.kill();
    await old.stop();
    const fresh = launch(NEW);
    cleanups.push(async () => {
      gate.resolve();
      release.resolve();
      await fresh.stop();
    });
    await fresh.start();
    await synced(NEW);

    release.resolve();
    await landed.promise;
    const record = await board.readRunner("laptop");
    expect({ version: record.version, sync: record.sync?.phase, syncing: hub.syncing }).toEqual({
      version: NEW,
      sync: "done",
      syncing: [],
    });
    gate.resolve();
    expect(await running.run(dispatch("eng-1", "lab"))).toMatchObject({
      runner: "laptop",
      exitReason: "completed",
    });
  });

  it("ends no more turns from a hello replaced while it ends them, so one acknowledged since carries on", async () => {
    const { board } = await Board.init(path.join(dir, "data"), { name: "restart" });
    await addWorkRoles(board);
    await board.addProject(USER, { slug: "lab" });
    for (const name of ["eng-1", "eng-2"]) {
      await board.addAgent(USER, { name, role: "engineer", cli: "claude", memberships: ["lab"] });
    }
    const running = await startTestSociety({
      board,
      runnerName: "pod",
      backends: () => ({ claude: held(Promise.resolve(), { count: 0 }) }),
    });
    society = running;
    const { hub, host } = running;
    // A stand-in for runner laptop, whose processes the test plays. The old one took turn A and
    // acknowledged it; turn B's job never reached it.
    const hello: RunnerHello = {
      protocol: RUNNER_PROTOCOL,
      version: OLD,
      os: "linux",
      clis: ["claude"],
      residentClis: [],
      steerableClis: [],
      stoppableClis: [],
      branchReads: true,
      branchChanges: true,
      quotaReads: true,
      imageReads: false,
      imageWrites: false,
      projectMoves: false,
      boardSync: false,
      capabilities: [],
      slots: null,
      turns: [],
    };
    await board.addRunner(USER, "laptop");
    await hub.register("laptop", hello);
    const sent: RunnerMessage[] = [];
    await hub.attach("laptop", (message) => sent.push(message) > 0);
    await board.placeProject("lab", "laptop");
    const first = running.run(dispatch("eng-1", "lab"));
    await vi.waitFor(() => expect(sent).toHaveLength(1), JOB_ARRIVAL_WAIT);
    const a = turnOf(sent[0]);
    hub.received("laptop", a);
    const second = running.run(dispatch("eng-2", "lab"));
    await vi.waitFor(() => expect(sent).toHaveLength(2), JOB_ARRIVAL_WAIT);
    const b = turnOf(sent[1]);
    expect(hub.unacknowledged("laptop")).toEqual([b]);

    // The new process's hello lists neither, so it ends A, and is held there, partway through.
    let armed = true;
    const caught = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    cleanups.push(() => Promise.resolve(release.resolve()));
    const abortTurn = host.abortTurn.bind(host);
    vi.spyOn(host, "abortTurn").mockImplementation(async (...args) => {
      if (armed) {
        armed = false;
        caught.resolve();
        await release.promise;
      }
      return abortTurn(...args);
    });
    const replaced = hub.register("laptop", { ...hello, version: NEW }, hub.helloArrived("laptop"));
    await caught.promise;
    // Its request is cut on the way, so the process says hello again, which keeps B, sent again
    // down its stream and acknowledged, all before the first hello's pass goes on.
    await hub.register("laptop", { ...hello, version: NEW }, hub.helloArrived("laptop"));
    const resent: RunnerMessage[] = [];
    await hub.attach("laptop", (message) => resent.push(message) > 0);
    expect(resent.map(turnOf)).toEqual([b]);
    hub.received("laptop", b);

    release.resolve();
    await replaced;
    expect(await first).toMatchObject({
      exitReason: "error",
      error: "runner laptop restarted during the turn",
    });
    expect(host.turnsOn("laptop")).toEqual([b]);
    await hub.turnOutcome("laptop", b, {
      exitReason: "completed",
      status: null,
      error: null,
      usage: ZERO_USAGE,
      costUsd: 0,
      session: "s",
      model: null,
      work: null,
      leftovers: false,
    });
    expect(await second).toMatchObject({ exitReason: "completed" });
  });
});
