import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { crc32 } from "node:zlib";
import {
  boardActionsIn,
  CliQuotaSchema,
  cronFailure,
  cronStoppedAt,
  IMAGE_LIMIT_BYTES,
  imageTypeOf,
  MEMBER_VERBS,
  VERB_DESCRIPTIONS,
  type HeartbeatCause,
  type MetricsWindow,
  type OpsSignal,
  type TurnExitReason,
  type TurnRecord,
  type Ulid,
  type VerbName,
} from "@stellaris/shared";
import { execa } from "execa";
import { ulid } from "ulid";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { EventLog } from "./events.js";
import {
  Board,
  BoardError,
  computeMetrics,
  IDEMPOTENCY_LOOKBACK,
  SYSTEM_ACTOR,
  THREAD_IDEMPOTENCY_LOOKBACK,
  tokenUse,
  type Actor,
  type BoardOptions,
  type TurnInFlight,
} from "./index.js";

const USER: Actor = { name: "user", role: "user" };
const ENG: Actor = { name: "eng-1", role: "engineer" };
const REV: Actor = { name: "rev-1", role: "reviewer" };

/** A turn's tokens, each kind a multiple of its input, so a sum is the tokens of the inputs' sum. */
const tokens = (input: number) => ({
  inputTokens: input,
  outputTokens: input / 10,
  cacheReadTokens: input * 10,
  cacheWriteTokens: input / 5,
});

/** The `n`th signal, with the fields every signal has and those `more` adds. */
const signal = (n: number, more: Partial<OpsSignal> = {}): OpsSignal => ({
  kind: n % 3 === 0 ? "waiting_stage" : n % 3 === 1 ? "backlog" : "turn_cost",
  key: `key-${n % 7}`,
  summary: `signal ${n}`,
  value: n,
  ...more,
});

/** A turn record of eng-1 in demo, in a thread's conversation or at home. */
/** A tool's result as a turn's transcript keeps it. */
const result = (name: string, ok: boolean) => ({
  ts: "2026-09-28T10:00:30.000Z",
  event: { type: "tool_result" as const, name, ok },
});

/** A skill's SKILL.md in a citizen's home, committed as a runner's push after a turn leaves it. */
async function homeSkill(board: Board, agent: string, name: string, text: string): Promise<void> {
  await mkdir(board.paths.agentSkill(agent, name), { recursive: true });
  await writeFile(board.paths.agentSkillFile(agent, name), text, "utf8");
  const home = board.paths.agent(agent);
  await execa("git", ["add", "--all"], { cwd: home });
  await execa(
    "git",
    ["-c", `user.name=${agent}`, "-c", "user.email=e@x", "commit", "-qm", "turn"],
    {
      cwd: home,
    },
  );
}

const turnIn = (thread: Ulid | undefined, at: string) => ({
  agent: "eng-1",
  project: "demo",
  ...(thread === undefined ? {} : { thread }),
  runner: "server",
  cli: "claude" as const,
  session: thread === undefined ? "home-session" : "task-session",
  trigger: { kind: "manual" as const, fromUser: true, reason: "" },
  startedAt: at,
  endedAt: null,
  exitReason: null,
  status: null,
  error: null,
  usage: null,
  costUsd: 0,
  toolCalls: 0,
  model: null,
});

/** A heartbeat's trigger, naming what it woke for. */
const heartbeat = (cause: HeartbeatCause) => ({
  kind: "heartbeat" as const,
  fromUser: false,
  reason: "",
  heartbeat: cause,
});

/** The smallest PNG there is: one transparent pixel. */
const PIXEL = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

/** A PNG chunk of `type` holding `data`, with its CRC. */
function pngChunk(type: string, data: Uint8Array): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const check = Buffer.alloc(4);
  check.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, check]);
}

/**
 * The pixel as a PNG of `size` bytes, a second chunk of image data filling it out: every byte of
 * it is a chunk that draws the picture, so the board keeps all of it.
 */
function pngOfSize(size: number, besideHeader: Buffer = Buffer.alloc(0)): Buffer {
  const fill = Buffer.alloc(size - PIXEL.length - besideHeader.length - 12);
  return Buffer.concat([
    PIXEL.subarray(0, 33),
    besideHeader,
    PIXEL.subarray(33, -12),
    pngChunk("IDAT", fill),
    PIXEL.subarray(-12),
  ]);
}

/** The images BoardKit's stripper and the board's run, with what is kept of each, from base64. */
const IMAGE_CASES = z
  .object({ name: z.string(), image: z.base64(), kept: z.base64().nullable() })
  .array()
  .parse(
    JSON.parse(
      await readFile(
        new URL("../../../apps/ios/fixtures/cases/image-metadata.json", import.meta.url),
        "utf8",
      ),
    ),
  )
  .map((each) => ({
    name: each.name,
    image: Buffer.from(each.image, "base64"),
    kept: each.kept === null ? null : Buffer.from(each.kept, "base64"),
  }));

/**
 * What keeping a case of `IMAGE_CASES` gives, named `what`, when the caller names the image
 * `name`: what is kept, or why it is refused.
 */
function keptOrRefused(each: (typeof IMAGE_CASES)[number], what: string, name: string): object {
  const type = imageTypeOf(each.image);
  const names = { png: "PNG", jpeg: "JPEG", gif: "GIF", webp: "WebP" };
  if (each.kept !== null) {
    return { what, type, size: each.kept.length, bytes: each.kept.toString("hex") };
  }
  return {
    what,
    code: "VALIDATION",
    message:
      type === null
        ? `${name} is not a PNG, JPEG, GIF, or WebP image by its first bytes`
        : `${name} does not read to its end as a ${names[type]}, so its metadata cannot be told from its picture; save it again and send that copy`,
  };
}

/** The refusal of ending a conversation under `who`'s turn there. */
function cut(who: string): object {
  return {
    code: "INVALID_STATE",
    message: expect.stringContaining(`while ${who} is in a turn there`),
  };
}

/** Demo's topic `notes` and its dashboard with one text at revision 1, and how each verb names its own. */
async function twoTexts(board: Board) {
  const body = "# Notes\n\nport 80, port 81\n";
  const topic = { project: "demo", topic: "notes" };
  await board.invoke(ENG, "write_knowledge", { ...topic, body, revision: 0 });
  await board.invoke(ENG, "update_dashboard", { project: "demo", body, revision: 0 });
  /** Everything a write changes: both files, the log, and the channel its notice goes to. */
  const stored = async (): Promise<unknown[]> => [
    await readFile(board.paths.projectKnowledgeFile("demo", "notes"), "utf8"),
    await readFile(board.paths.dashboard("demo"), "utf8"),
    (await board.readEvents(null)).length,
    (await board.listChannel("demo/general")).length,
  ];
  const refusal = (verb: VerbName, input: object): Promise<unknown> =>
    board.invoke(ENG, verb, input).then(
      () => "written",
      (error: unknown) => error,
    );
  const verbs = [
    { verb: "write_knowledge", where: topic, subject: "the knowledge topic notes of demo" },
    { verb: "update_dashboard", where: { project: "demo" }, subject: "the dashboard of demo" },
  ] as const;
  return { body, stored, refusal, verbs };
}
const RETITLED = { old: "# Notes", new: "# Ports" };

describe("Board", () => {
  let dir: string;
  let clock: Date;
  const now = (): Date => clock;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "stellaris-"));
    clock = new Date("2026-09-28T10:00:00.000Z");
  });

  afterEach(async () => {
    // A spy a failed test left in place would count the next test's calls too.
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  /** A society whose leases last a minute, unless `options` gives the board's own. */
  async function society(options: BoardOptions = { leaseMs: 60_000 }) {
    const { board, userToken } = await Board.init(
      dir,
      { name: "test society" },
      { now, ...options },
    );
    // A second channel, beside the default general, for topics that do not belong in it.
    await board.addProject(USER, { slug: "demo", channels: ["general", "dev"] });
    for (const role of ["engineer", "reviewer"]) {
      await board.setRoleCharter(USER, {
        name: role,
        purpose: `The ${role} of the test society.`,
        verbs: [...MEMBER_VERBS],
        wakeTriggers: ["heartbeat"],
      });
    }
    const eng = await board.addAgent(USER, {
      name: "eng-1",
      role: "engineer",
      cli: "claude",
      memberships: ["demo"],
    });
    const rev = await board.addAgent(USER, {
      name: "rev-1",
      role: "reviewer",
      cli: "codex",
      memberships: ["demo"],
    });
    return { board, userToken, eng, rev };
  }

  it("initializes a society with seed roles, channels, the server runner, and a user", async () => {
    const { board, userToken } = await society();
    expect((await board.society()).channels).toEqual(["general", "governance", "asks"]);
    const roles = (await board.listRoles()).map((role) => role.name).toSorted();
    expect(roles).toEqual(["concierge", "engineer", "reviewer", "steward", "user"]);
    expect(board.resolveToken(userToken)).toEqual(USER);
    expect(board.resolveToken("stl_not-a-token")).toBeNull();
    // The user takes no turns and reads no digest, so it follows no channel.
    expect((await board.readAgent("user")).subscriptions).toEqual([]);
    expect((await board.readProject("demo")).members.toSorted()).toEqual(["eng-1", "rev-1"]);
    await expect(Board.init(dir, { name: "again" })).rejects.toMatchObject({
      code: "ALREADY_EXISTS",
    });
  });

  it("signs the user in for a while, across a restart, until signed out or expired", async () => {
    const { board, userToken } = await society();
    const first = await board.signIn("kr4t0n", 60_000);
    const avatar = "https://avatars.githubusercontent.com/u/1001?v=4";
    const second = await board.signIn("kr4t0n", 120_000, avatar);
    expect(board.resolveToken(first)).toEqual(USER);
    expect(board.signInOf(first)).toEqual({ login: "kr4t0n", avatarUrl: undefined });
    expect(board.signInOf(userToken)).toBeNull();
    // The board keeps only hashes of sign-ins, as of every other token.
    const stored = await readFile(path.join(board.paths.state(), "sign-ins.json"), "utf8");
    expect(stored).not.toContain(first);

    expect(await board.signOut(first)).toBe(true);
    expect(await board.signOut(first)).toBe(false);
    expect(await board.signOut(userToken)).toBe(false);
    expect(board.resolveToken(first)).toBeNull();
    expect(board.resolveToken(userToken)).toEqual(USER);

    const reopened = await Board.open(dir, { now });
    expect(reopened.resolveToken(second)).toEqual(USER);
    expect(reopened.signInOf(second)).toEqual({ login: "kr4t0n", avatarUrl: avatar });
    clock = new Date(clock.getTime() + 120_000);
    expect(reopened.resolveToken(second)).toBeNull();
    expect(reopened.signInOf(second)).toBeNull();
    const types = (await reopened.readEvents(null)).map((event) => event.type);
    expect(types.filter((type) => type.startsWith("user.signed"))).toEqual([
      "user.signed_in",
      "user.signed_in",
      "user.signed_out",
    ]);
  });

  it("rotates the user token: the old one stops working, the new one lasts", async () => {
    const { board, userToken } = await society();
    const rotated = await board.rotateUserToken();
    expect(board.resolveToken(userToken)).toBeNull();
    expect(board.resolveToken(rotated)).toEqual(USER);
    const reopened = await Board.open(dir);
    expect(reopened.resolveToken(userToken)).toBeNull();
    expect(reopened.resolveToken(rotated)).toEqual(USER);
  });

  it("post, claim, review, close: the Phase 0 exit criterion", async () => {
    const { board, eng } = await society();
    expect(board.resolveToken(eng.token)).toEqual(ENG);

    const brief = await board.postMessage(USER, {
      channel: "demo/general",
      body: "Brief: build the thing. @eng-1 please start.",
    });
    expect(brief.mentions).toEqual(["eng-1"]);
    const task = await board.createTask(USER, {
      project: "demo",
      title: "Build the thing",
      body: "Details.",
      stages: [
        { name: "build", role: "engineer" },
        { name: "review", role: "reviewer", gate: true },
      ],
    });
    expect(task.stages.map((stage) => [stage.id, stage.name])).toEqual([
      ["s1", "build"],
      ["s2", "review"],
    ]);
    expect(task).toMatchObject({ status: "open", stage: "s1", onDone: "none" });

    const digest = await board.readDigest(ENG);
    expect(digest.messages.map((m) => m.id)).toEqual([brief.id]);
    expect(digest.cursor).toBe(brief.id);
    expect((await board.readDigest(ENG)).messages).toEqual([]);

    await expect(board.claimTask(REV, { task_id: task.id })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    const claimed = await board.claimTask(ENG, { task_id: task.id });
    expect(claimed.status).toBe("claimed");
    expect(claimed.claimedBy).toBe("eng-1");
    expect(claimed.leaseExpiresAt).toBe("2026-09-28T10:01:00.000Z");
    await expect(board.claimTask(REV, { task_id: task.id })).rejects.toMatchObject({
      code: "CLAIM_CONFLICT",
    });

    // The task's thread opened with it, on the project's general channel, under the task's id.
    expect(await board.readThread(task.id)).toMatchObject({
      channel: "demo/general",
      state: "open",
      openedBy: "user",
      subject: { kind: "task", id: task.id },
    });
    const threadMessage = await board.postMessage(ENG, {
      body: "Working on it.",
      thread_id: task.id,
    });
    expect(threadMessage).toMatchObject({ channel: "demo/general", thread: task.id });
    // The reviewer is not in the thread while the build is held.
    const reviewerDigest = await board.readDigest(REV);
    expect(reviewerDigest.messages.map((m) => m.id)).toEqual([brief.id]);

    const reviewing = await board.advanceTask(ENG, { task_id: task.id, note: "PR ready" });
    expect(reviewing).toMatchObject({ status: "open", stage: "s2" });
    expect(reviewing.body.trim()).toBe("Details.");
    expect(reviewing.claimedBy).toBeUndefined();
    const [, handover] = await board.listThread(task.id);
    expect(handover).toMatchObject({
      author: "eng-1",
      body: "PR ready\n",
      step: { action: "advanced", stage: "s1", to: "s2" },
    });
    // The review waits for the reviewer, which is now in the thread and reads the handover; the
    // step itself does not count toward a heartbeat, the talk before it does.
    expect(await board.unreadByConversation(REV)).toEqual([
      { scope: "demo", thread: task.id, channel: null, place: null, count: 1 },
    ]);
    expect((await board.readDigest(REV, { advance: false })).messages.map((m) => m.id)).toEqual([
      threadMessage.id,
      handover?.id,
    ]);
    await expect(board.claimTask(ENG, { task_id: task.id })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await board.claimTask(REV, { task_id: task.id });
    await expect(
      board.closeThread(REV, { thread_id: task.id, summary: "Shipped." }),
    ).rejects.toMatchObject({ code: "INVALID_STATE" });
    expect((await board.getTask(REV, { task_id: task.id })).messages.map((m) => m.body)).toEqual([
      "Working on it.\n",
      "PR ready\n",
    ]);
    const done = await board.advanceTask(REV, { task_id: task.id, note: "Approved." });
    expect(done.status).toBe("done");
    expect(done.leaseExpiresAt).toBeUndefined();
    expect(done.stages.map((stage) => stage.completedBy)).toEqual(["eng-1", "rev-1"]);
    expect(await board.readThread(task.id)).toMatchObject({ state: "closed", closedBy: "rev-1" });
    expect((await board.listThread(task.id)).at(-1)).toMatchObject({
      author: "rev-1",
      step: { action: "advanced", stage: "s2", to: null },
    });
    expect((await board.listChannel("demo/general")).map((m) => m.id)).toEqual([brief.id]);
    await expect(
      board.updateTask(ENG, { task_id: task.id, note: "One more thing." }),
    ).rejects.toMatchObject({ code: "INVALID_STATE" });

    const types = (await board.readEvents(null)).map((event) => event.type);
    expect(types).toEqual(
      expect.arrayContaining([
        "society.initialized",
        "project.added",
        "agent.added",
        "message.posted",
        "task.created",
        "task.claimed",
        "thread.opened",
        "task.advanced",
        "task.completed",
        "thread.closed",
      ]),
    );
  });

  it("stores a post sent again with its idempotency key once, in a thread and in a channel", async () => {
    const { board } = await society();
    const thread = await board.openThread(USER, { channel: "demo/general", title: "Keys" });
    const key = "post-key-for-a-retry-0001";
    const events = async () =>
      (await board.readEvents(null)).filter((event) => event.type === "message.posted").length;
    const before = await events();

    // The answer was lost, so the client sends the same post with the same key: one message.
    const first = await board.postMessage(USER, {
      thread_id: thread.id,
      body: "Ship it.",
      idempotency_key: key,
    });
    const again = await board.postMessage(USER, {
      thread_id: thread.id,
      body: "Ship it.",
      idempotency_key: key,
    });
    expect(first.idempotencyKey).toBe(key);
    expect(again.id).toBe(first.id);
    expect((await board.listThread(thread.id)).map((message) => message.id)).toEqual([first.id]);
    expect(await events()).toBe(before + 1);

    // The same in a channel, where a different key is a different post.
    const posted = await board.postMessage(USER, {
      channel: "demo/dev",
      body: "Ship it.",
      idempotency_key: key,
    });
    const repeated = await board.postMessage(USER, {
      channel: "demo/dev",
      body: "Ship it.",
      idempotency_key: key,
    });
    const other = await board.postMessage(USER, {
      channel: "demo/dev",
      body: "Ship it.",
      idempotency_key: "post-key-for-a-retry-0002",
    });
    expect(repeated.id).toBe(posted.id);
    expect(other.id).not.toBe(posted.id);
    expect(
      (await board.listChannel("demo/dev")).filter((m) => m.body.trim() === "Ship it."),
    ).toHaveLength(2);

    // A key is its author's, in its place: another author, or another place, posts anew.
    const byEng = await board.postMessage(ENG, {
      thread_id: thread.id,
      body: "Ship it.",
      idempotency_key: key,
    });
    expect(byEng.id).not.toBe(first.id);
    const elsewhere = await board.postMessage(USER, {
      channel: "demo/general",
      body: "Ship it.",
      idempotency_key: key,
    });
    expect(elsewhere.id).not.toBe(first.id);

    // The key sent with another text is refused rather than answered with the first.
    await expect(
      board.postMessage(USER, { thread_id: thread.id, body: "Ship it now.", idempotency_key: key }),
    ).rejects.toMatchObject({ code: "ALREADY_EXISTS" });
    expect(await board.listThread(thread.id)).toHaveLength(2);
  });

  it("looks for a post's key among its author's latest posts there", async () => {
    const { board } = await society();
    const thread = await board.openThread(USER, { channel: "demo/general", title: "Keys" });
    const key = "post-key-for-a-retry-0001";
    const first = await board.postMessage(USER, {
      thread_id: thread.id,
      body: "One.",
      idempotency_key: key,
    });
    // Others' posts in between don't push it out of reach.
    for (let n = 0; n < IDEMPOTENCY_LOOKBACK + 5; n += 1) {
      await board.postMessage(ENG, { thread_id: thread.id, body: `Eng ${n}.` });
    }
    for (let n = 0; n < IDEMPOTENCY_LOOKBACK - 1; n += 1) {
      await board.postMessage(USER, { thread_id: thread.id, body: `User ${n}.` });
    }
    expect(
      (await board.postMessage(USER, { thread_id: thread.id, body: "One.", idempotency_key: key }))
        .id,
    ).toBe(first.id);
    // One more of the author's own posts, and the key is past the look.
    await board.postMessage(USER, { thread_id: thread.id, body: "Last." });
    const late = await board.postMessage(USER, {
      thread_id: thread.id,
      body: "One.",
      idempotency_key: key,
    });
    expect(late.id).not.toBe(first.id);
  });

  it("refuses an idempotency key that isn't 16 to 64 letters, digits, hyphens or underscores", async () => {
    const { board } = await society();
    for (const key of ["short", "x".repeat(65), "has a space in it, so no"]) {
      await expect(
        board.postMessage(USER, { channel: "demo/general", body: "Hi.", idempotency_key: key }),
      ).rejects.toThrow("expected 16-64 letters, digits, hyphens, or underscores");
      await expect(
        board.openThread(USER, { channel: "demo/general", title: "Hi", idempotency_key: key }),
      ).rejects.toThrow("expected 16-64 letters, digits, hyphens, or underscores");
    }
    expect(await board.listThreads()).toHaveLength(0);
  });

  it("opens a thread sent again with its idempotency key once, after a restart too", async () => {
    const { board } = await society();
    const key = "open-key-for-a-retry-0001";
    const opened = async () =>
      (await board.readEvents(null)).filter((event) => event.type === "thread.opened").length;
    const titled = async (title: string) =>
      (await board.listThreads()).filter((thread) => thread.title === title);
    const before = await opened();

    // The answer was lost, so the client opens again with the same key: one thread, one event.
    const first = await board.openThread(USER, {
      channel: "demo/general",
      title: "Rollout order",
      idempotency_key: key,
    });
    const again = await board.openThread(USER, {
      channel: "demo/general",
      title: "Rollout order",
      idempotency_key: key,
    });
    expect(first.idempotencyKey).toBe(key);
    expect(again).toEqual(first);
    expect(await titled("Rollout order")).toHaveLength(1);
    expect(await opened()).toBe(before + 1);

    // The key is in the thread's record, so a board opened again on the same data still has it.
    const reopened = await Board.open(dir, { now });
    expect(
      await reopened.openThread(USER, {
        channel: "demo/general",
        title: "Rollout order",
        idempotency_key: key,
      }),
    ).toEqual(first);

    // The key sent with another title is refused rather than answered with the first.
    await expect(
      board.openThread(USER, { channel: "demo/general", title: "Rollback", idempotency_key: key }),
    ).rejects.toMatchObject({ code: "ALREADY_EXISTS" });
    expect(await titled("Rollback")).toHaveLength(0);

    // A key is its opener's, on its channel: another author, another channel of the project, or a
    // channel of the society opens a thread of its own.
    const byEng = await board.openThread(ENG, {
      channel: "demo/general",
      title: "Rollout order",
      idempotency_key: key,
    });
    const onDev = await board.openThread(USER, {
      channel: "demo/dev",
      title: "Rollout order",
      idempotency_key: key,
    });
    const inSociety = await board.openThread(USER, {
      channel: "general",
      title: "Rollout order",
      idempotency_key: key,
    });
    expect(new Set([first.id, byEng.id, onDev.id, inSociety.id]).size).toBe(4);
    expect(await titled("Rollout order")).toHaveLength(4);
    expect(await opened()).toBe(before + 4);

    // An open without a key, and the threads a task opens, keep none.
    const plain = await board.openThread(USER, { channel: "demo/general", title: "Rollout order" });
    expect(plain.id).not.toBe(first.id);
    expect(plain).not.toHaveProperty("idempotencyKey");
    const task = await board.createTask(USER, { project: "demo", title: "build" });
    expect(await board.readThread(task.id)).not.toHaveProperty("idempotencyKey");
  });

  it("looks for an open's key among the newest threads of the scope, whoever opened them", async () => {
    const { board } = await society();
    const key = "open-key-for-a-retry-0001";
    const open = () =>
      board.openThread(USER, { channel: "demo/general", title: "Keyed", idempotency_key: key });
    const first = await open();
    // Threads opened in the society's channels sit in another scope, so they don't count.
    for (let n = 0; n < THREAD_IDEMPOTENCY_LOOKBACK; n += 1) {
      await board.openThread(USER, { channel: "general", title: `Society ${n}` });
    }
    // Anyone's threads in the project do: one less than the look, and the key is still found.
    for (let n = 0; n < THREAD_IDEMPOTENCY_LOOKBACK - 1; n += 1) {
      await board.openThread(ENG, { channel: "demo/dev", title: `Eng ${n}` });
    }
    expect((await open()).id).toBe(first.id);
    // One more, and the key is past the look: the open makes a thread of its own.
    await board.openThread(ENG, { channel: "demo/dev", title: "One more" });
    expect((await open()).id).not.toBe(first.id);
  });

  it("files a citizen's digest by the scope a turn reads it in, with a cursor per scope", async () => {
    const { board } = await society();
    await board.addProject(USER, { slug: "lab" });
    await board.joinProject(USER, { project: "lab", agent: "eng-1" });
    const inDemo = await board.postMessage(USER, { channel: "demo/general", body: "@eng-1 demo" });
    const inLab = await board.postMessage(USER, { channel: "lab/general", body: "@eng-1 lab" });
    const inSociety = await board.postMessage(USER, { channel: "general", body: "@eng-1 news" });
    const ids = async (scope?: string): Promise<Ulid[]> =>
      (
        await board.readDigest(
          { ...ENG, ...(scope === undefined ? {} : { scope }) },
          { advance: false },
        )
      ).messages.map((m) => m.id);

    // A society channel is filed where a mention there wakes eng-1: outside any project.
    expect(await ids("demo")).toEqual([inDemo.id]);
    expect(await ids("lab")).toEqual([inLab.id]);
    expect(await ids("society")).toEqual([inSociety.id]);
    expect(await ids()).toEqual([inDemo.id, inLab.id, inSociety.id]);

    // A turn in lab moves lab's cursor alone, and a turn that read earlier but ends later cannot
    // rewind demo's.
    await board.setDigestCursor("eng-1", "lab", inLab.id);
    expect(await ids("lab")).toEqual([]);
    expect(await ids("demo")).toEqual([inDemo.id]);
    await board.setDigestCursor("eng-1", "demo", inSociety.id);
    await board.setDigestCursor("eng-1", "demo", inDemo.id);
    expect(await ids("demo")).toEqual([]);

    // A turn token names its scope, so read_inbox in a turn reads and advances that scope only.
    const later = await board.postMessage(USER, { channel: "lab/general", body: "@eng-1 more" });
    const elsewhere = await board.postMessage(USER, {
      channel: "demo/general",
      body: "@eng-1 too",
    });
    const turnActor = board.resolveToken(board.issueTurnToken("eng-1", "engineer", 60_000, "lab"));
    expect(turnActor).toEqual({ ...ENG, scope: "lab" });
    if (turnActor === null) {
      throw new Error("the turn token did not resolve");
    }
    expect((await board.readDigest(turnActor)).messages.map((m) => m.id)).toEqual([later.id]);
    expect(await ids("lab")).toEqual([]);
    expect(await ids("demo")).toEqual([elsewhere.id]);
  });

  it("carries news to a work role's next general conversation, in a project or outside, once", async () => {
    const { board } = await society();
    await board.addAgent(USER, { name: "desk", role: "concierge", cli: "claude" });
    const task = await board.createTask(USER, { project: "demo", title: "build" });
    const ids = async (scope: string, thread?: string): Promise<string[]> =>
      (
        await board.readDigest(
          { ...ENG, scope, ...(thread === undefined ? {} : { thread }) },
          { advance: false },
        )
      ).messages.map((m) => m.id);

    // News in general, which eng-1 follows: whichever general conversation reads first gets it,
    // and a task's thread never does.
    const news = await board.postMessage(REV, { channel: "general", body: "the build is green" });
    expect(await ids("demo")).toEqual([news.id]);
    expect(await ids("society")).toEqual([news.id]);
    expect(await ids("demo", task.id)).toEqual([]);
    // It is read once: a turn in demo read it, so the turn outside projects does not again.
    await board.setDigestCursor("eng-1", "demo", news.id);
    expect(await ids("society")).toEqual([]);

    // A question in general is no news: it goes where it was asked, outside projects, alone.
    const asked = await board.postMessage(USER, { channel: "general", body: "@eng-1 a question" });
    const later = await board.postMessage(REV, { channel: "general", body: "and the docs too" });
    expect(await ids("society")).toEqual([asked.id, later.id]);
    expect(await ids("demo")).toEqual([later.id]);
    await board.setDigestCursor("eng-1", "society", later.id);
    expect(await ids("demo")).toEqual([]);

    // News wakes no work role; a society role reads it in its own scope, where its heartbeat looks:
    // rev-1's three posts and the user's, in general, which the front desk follows.
    await board.postMessage(REV, { channel: "general", body: "one more thing" });
    expect(await board.unreadByConversation(ENG)).toEqual([]);
    expect(await board.unreadByConversation({ name: "desk", role: "concierge" })).toEqual([
      { scope: "society", thread: null, channel: null, place: null, count: 4 },
    ]);
  });

  it("leaves a user post naming a citizen who wakes out of the front desk's count, and in its thread", async () => {
    const { board } = await society();
    await board.addAgent(USER, { name: "desk", role: "concierge", cli: "claude" });
    await board.addAgent(USER, { name: "ghost", role: "reviewer", cli: null });
    await board.addAgent(USER, { name: "old", role: "reviewer", cli: "claude" });
    await board.retireAgent(USER, { name: "old", reason: "test" });
    const DESK: Actor = { name: "desk", role: "concierge" };
    const task = await board.createTask(DESK, {
      project: "demo",
      title: "build",
      stages: [{ name: "build", agent: "eng-1" }],
    });
    const topic = await board.openThread(REV, { channel: "demo/general", title: "the logo" });
    const thread = async (id: Ulid): Promise<string[]> =>
      (
        await board.readDigest({ ...DESK, scope: "society", thread: id }, { advance: false })
      ).messages.map((m) => m.id);
    const unread = async () =>
      (await board.unreadByConversation(DESK)).map(({ thread: id, place, count }) => ({
        where: id === task.id ? "task" : id === topic.id ? "topic" : (place ?? "home"),
        count,
      }));

    // A post naming a citizen who wakes is theirs, in a task's thread, a topic's, or a channel.
    const inTask = await board.postMessage(USER, { thread_id: task.id, body: "@eng-1 go ahead" });
    const inTopic = await board.postMessage(USER, { thread_id: topic.id, body: "@rev-1 which?" });
    await board.postMessage(USER, { channel: "demo/general", body: "@eng-1 and the docs" });
    expect(await unread()).toEqual([]);
    expect(
      (await board.readDigest({ ...DESK, scope: "society", place: "demo" }, { advance: false }))
        .messages,
    ).toEqual([]);

    // One naming nobody who wakes, a typo, a retired or CLI-less citizen, or nobody at all, is
    // the front desk's, wherever it is.
    const typo = await board.postMessage(USER, {
      thread_id: task.id,
      body: "@klin and the tests?",
    });
    const gone = await board.postMessage(USER, { thread_id: task.id, body: "@old or @ghost?" });
    const nobody = await board.postMessage(USER, { channel: "demo/general", body: "anyone?" });
    expect(await unread()).toEqual([
      { where: "task", count: 2 },
      { where: "demo", count: 1 },
    ]);
    expect(
      (
        await board.readDigest({ ...DESK, scope: "society", place: "demo" }, { advance: false })
      ).messages.map((m) => m.id),
    ).toEqual([nobody.id]);

    // When someone asks the front desk in the thread, the ask counts, and its turn there reads
    // the earlier post too.
    const askTask = await board.postMessage(ENG, { thread_id: task.id, body: "@desk a gate?" });
    const askTopic = await board.postMessage(REV, { thread_id: topic.id, body: "@desk who says?" });
    expect(await unread()).toEqual([
      { where: "task", count: 3 },
      { where: "demo", count: 1 },
      { where: "topic", count: 1 },
    ]);
    expect(await thread(task.id)).toEqual([inTask.id, typo.id, gone.id, askTask.id]);
    expect(await thread(topic.id)).toEqual([inTopic.id, askTopic.id]);
  });

  it("counts an ask for the front desk whatever it names, and a reply in its thread as any post", async () => {
    const { board } = await society();
    await board.addAgent(USER, { name: "desk", role: "concierge", cli: "claude" });
    const DESK: Actor = { name: "desk", role: "concierge" };
    const ask = async (body: string) => {
      const thread = await board.openThread(USER, { channel: "asks", title: body });
      return { thread, ask: await board.postMessage(USER, { thread_id: thread.id, body }) };
    };
    const unread = async () =>
      (await board.unreadByConversation(DESK)).map(({ thread: id, count }) => ({
        where: id === naming.thread.id ? "naming" : id === nobody.thread.id ? "nobody" : id,
        count,
      }));

    // An ask is the front desk's whatever it names, and so is one naming nobody, once.
    const naming = await ask("@eng-1 can you add a health check?");
    const nobody = await ask("@desk what runs where?");
    expect(await unread()).toEqual([
      { where: "naming", count: 1 },
      { where: "nobody", count: 1 },
    ]);
    expect(
      (
        await board.readDigest(
          { ...DESK, scope: "society", thread: naming.thread.id },
          { advance: false },
        )
      ).messages.map((m) => m.id),
    ).toEqual([naming.ask.id]);

    // A reply in an ask's thread naming a citizen who wakes is theirs, and so is the first post of
    // a thread on another channel.
    await board.postMessage(USER, { thread_id: naming.thread.id, body: "@eng-1 and the docs" });
    const topic = await board.openThread(USER, { channel: "general", title: "the logo" });
    await board.postMessage(USER, { thread_id: topic.id, body: "@rev-1 which one?" });
    expect(await unread()).toEqual([
      { where: "naming", count: 1 },
      { where: "nobody", count: 1 },
    ]);

    // A reply naming nobody who wakes is the desk's, as anywhere.
    await board.postMessage(USER, { thread_id: naming.thread.id, body: "and the tests?" });
    expect(await unread()).toEqual([
      { where: "naming", count: 2 },
      { where: "nobody", count: 1 },
    ]);
  });

  it("scans a digest without holding up a post, and counts nothing written during the scan", async () => {
    const { board } = await society();
    for (let n = 0; n < 500; n += 1) {
      await board.postMessage(REV, { channel: "demo/general", body: `@eng-1 note ${n}` });
    }
    let scanned = false;
    const scan = board.unreadByConversation(ENG).then((counts) => {
      scanned = true;
      return counts;
    });
    await board.postMessage(REV, { channel: "demo/general", body: "@eng-1 meanwhile" });
    // The post did not wait for the heartbeat's scan of five hundred messages.
    expect(scanned).toBe(false);
    // The scan took its mark before the post, so it counts the five hundred alone; the next sees it.
    expect(await scan).toEqual([
      { scope: "demo", thread: null, channel: null, place: null, count: 500 },
    ]);
    expect(await board.unreadByConversation(ENG)).toEqual([
      { scope: "demo", thread: null, channel: null, place: null, count: 501 },
    ]);
  });

  it("never moves a cursor past a message written while its digest was read", async () => {
    const { board } = await society();
    const posted: string[] = [];
    const delivered = new Set<string>();
    for (let round = 0; round < 20; round += 1) {
      const [digest, ...posts] = await Promise.all([
        board.readDigest(ENG, { advance: true }),
        board.postMessage(USER, { channel: "demo/dev", body: `@eng-1 dev ${round}` }),
        board.postMessage(USER, { channel: "demo/general", body: `@eng-1 general ${round}` }),
      ]);
      posted.push(...posts.map((post) => post.id));
      for (const message of digest.messages) {
        delivered.add(message.id);
      }
    }
    for (const message of (await board.readDigest(ENG, { advance: true })).messages) {
      delivered.add(message.id);
    }
    expect(posted.filter((id) => !delivered.has(id))).toEqual([]);
  });

  it("names on a stage only a citizen who could hold it", async () => {
    const { board } = await society();
    await board.addProject(USER, { slug: "lab" });
    await board.addAgent(USER, {
      name: "eng-2",
      role: "engineer",
      cli: "claude",
      memberships: ["lab"],
    });
    await board.addAgent(USER, { name: "desk", role: "concierge", cli: "claude" });
    const refused = { code: "INVALID_STATE" };
    // A member, a role, nobody, and the user, who may hold any stage, are all fine.
    const task = await board.createTask(USER, {
      project: "demo",
      title: "t",
      stages: [
        { name: "build", agent: "eng-1" },
        { name: "review", role: "reviewer" },
        { name: "polish" },
        { name: "sign off", agent: "user" },
      ],
    });
    // A citizen of another project could never claim it, nor could a society role.
    for (const agent of ["eng-2", "desk"]) {
      await expect(
        board.createTask(USER, { project: "demo", title: "u", stages: [{ name: "build", agent }] }),
      ).rejects.toMatchObject(refused);
      await expect(
        board.planTask(USER, {
          task_id: task.id,
          stages: [
            { id: "s1", name: "build", agent: "eng-1" },
            { name: "extra", agent },
          ],
        }),
      ).rejects.toMatchObject(refused);
    }
    // Once added to the project, it may be named.
    await board.joinProject(USER, { project: "demo", agent: "eng-2" });
    await board.planTask(USER, {
      task_id: task.id,
      stages: [
        { id: "s1", name: "build", agent: "eng-1" },
        { name: "extra", agent: "eng-2" },
      ],
    });
  });

  it("keeps society roles out of every project, by every path", async () => {
    const { board } = await society();
    await board.addAgent(USER, { name: "desk", role: "concierge", cli: "claude" });
    const DESK = { name: "desk", role: "concierge" };
    const refused = { code: "INVALID_STATE" };
    // Joining itself, or being moved by the user.
    await expect(board.joinProject(DESK, { project: "demo" })).rejects.toMatchObject(refused);
    await expect(board.joinProject(USER, { project: "demo", agent: "desk" })).rejects.toMatchObject(
      refused,
    );
    // Added, directly or by a member proposal, with a project.
    await expect(
      board.addAgent(USER, { name: "stew", role: "steward", cli: "claude", memberships: ["demo"] }),
    ).rejects.toMatchObject(refused);
    await expect(
      board.propose(DESK, {
        kind: "member",
        charter: { name: "stew", role: "steward", cli: "claude", memberships: ["demo"] },
      }),
    ).rejects.toMatchObject(refused);
    // A work role whose member is in a project cannot become a society role.
    await expect(
      board.setRoleCharter(USER, {
        name: "engineer",
        purpose: "Builds.",
        verbs: [...MEMBER_VERBS],
        societyScope: true,
      }),
    ).rejects.toMatchObject(refused);
    // It still moves others: staffing a project is how the front desk routes work.
    await board.addAgent(USER, { name: "eng-2", role: "engineer", cli: "claude" });
    await board.joinProject(DESK, { project: "demo", agent: "eng-2" });
    expect((await board.readAgent("eng-2")).memberships).toEqual(["demo"]);
    expect((await board.readAgent("desk")).memberships).toEqual([]);
  });

  it("files each thread in a conversation of its own, with its own cursor, session, and last turn", async () => {
    const { board } = await society();
    const task = await board.createTask(USER, {
      project: "demo",
      title: "build",
      stages: [{ name: "build", role: "engineer" }],
    });
    const topic = await board.openThread(ENG, { channel: "demo/dev", title: "which library?" });
    const inChannel = await board.postMessage(USER, {
      channel: "demo/general",
      body: "@eng-1 a channel question",
    });
    const inTask = await board.postMessage(REV, { thread_id: task.id, body: "@eng-1 the spec" });
    const inTopic = await board.postMessage(REV, { thread_id: topic.id, body: "try zod" });
    const ids = async (thread?: Ulid): Promise<Ulid[]> =>
      (
        await board.readDigest(
          { ...ENG, scope: "demo", ...(thread === undefined ? {} : { thread }) },
          { advance: false },
        )
      ).messages.map((m) => m.id);

    // The home conversation carries the channels; each thread is a conversation of its own.
    expect(await ids()).toEqual([inChannel.id]);
    expect(await ids(task.id)).toEqual([inTask.id]);
    expect(await ids(topic.id)).toEqual([inTopic.id]);
    expect(await board.unreadByConversation(ENG)).toEqual([
      { scope: "demo", thread: null, channel: null, place: null, count: 1 },
      { scope: "demo", thread: task.id, channel: null, place: null, count: 1 },
      { scope: "demo", thread: topic.id, channel: null, place: null, count: 1 },
    ]);

    // A turn in one thread moves that thread's cursor alone, and a thread token reads its thread.
    await board.setDigestCursor("eng-1", "demo", inTask.id, task.id);
    expect(await ids(task.id)).toEqual([]);
    expect(await ids()).toEqual([inChannel.id]);
    const token = board.issueTurnToken("eng-1", "engineer", 60_000, "demo", topic.id);
    const turnActor = board.resolveToken(token);
    expect(turnActor).toEqual({ ...ENG, scope: "demo", thread: topic.id });
    if (turnActor === null) {
      throw new Error("the turn token did not resolve");
    }
    expect((await board.readDigest(turnActor)).messages.map((m) => m.id)).toEqual([inTopic.id]);
    expect(await ids(topic.id)).toEqual([]);

    // Sessions and last turns are kept per conversation; the latest of a scope is any of them.
    await board.writeSession("eng-1", "demo", "claude", "home-session", "pod");
    await board.writeSession("eng-1", "demo", "claude", "task-session", "pod", task.id);
    expect(await board.readSessions("eng-1", "demo")).toEqual({
      claude: "home-session",
      runner: "pod",
    });
    expect(await board.readSessions("eng-1", "demo", task.id)).toEqual({
      claude: "task-session",
      runner: "pod",
    });
    // Each CLI's session is kept beside the others'.
    await board.writeSession("eng-1", "demo", "antigravity", "agy-session", "pod", task.id);
    await board.writeSession("eng-1", "demo", "grok", "grok-session", "pod", task.id);
    expect(await board.readSessions("eng-1", "demo", task.id)).toEqual({
      claude: "task-session",
      antigravity: "agy-session",
      grok: "grok-session",
      runner: "pod",
    });
    // Two turns in one scope at once: each pairs its start with its own end.
    clock = new Date("2026-09-28T10:01:00.000Z");
    const home = await board.beginTurn(turnIn(undefined, clock.toISOString()));
    clock = new Date("2026-09-28T10:02:00.000Z");
    const inThread = await board.beginTurn(turnIn(task.id, clock.toISOString()));
    const usage = {
      inputTokens: 12,
      outputTokens: 340,
      cacheReadTokens: 56_000,
      cacheWriteTokens: 780,
    };
    await board.finishTurn({
      ...inThread,
      endedAt: "2026-09-28T10:04:00.000Z",
      exitReason: "completed",
      usage,
    });
    await board.finishTurn({
      ...home,
      endedAt: "2026-09-28T10:03:00.000Z",
      exitReason: "completed",
    });
    expect((await board.readLastTurn("eng-1", "demo"))?.session).toBe("home-session");
    expect((await board.readLastTurn("eng-1", "demo", task.id))?.session).toBe("task-session");
    expect((await board.readLatestTurn("eng-1", "demo"))?.thread).toBe(task.id);
    // The history carries the tokens a turn reported, and none for a turn that reported none.
    expect(
      (await board.listTurns("eng-1")).map((entry) => [entry.thread, entry.startedAt, entry.usage]),
    ).toEqual([
      [task.id, "2026-09-28T10:02:00.000Z", usage],
      [undefined, "2026-09-28T10:01:00.000Z", undefined],
    ]);
    // The roster's line names the conversation of the citizen's latest turn beside its scope.
    const outcome = async () =>
      (await board.listMembers()).find((m) => m.name === "eng-1")?.lastTurnOutcome;
    expect(await outcome()).toBe(`manual on demo in thread ${task.id}: completed`);
    const elsewhere = [
      ["10:05", { channel: "dev" }, "manual on demo in #dev: completed"],
      [
        "10:06",
        { project: "society", place: "lab" },
        "manual on society in lab's channels: completed",
      ],
      ["10:07", {}, "manual on demo: completed"],
    ] as const;
    for (const [at, where, line] of elsewhere) {
      const turn = await board.beginTurn({
        ...turnIn(undefined, `2026-09-28T${at}:00.000Z`),
        ...where,
      });
      await board.finishTurn({
        ...turn,
        endedAt: `2026-09-28T${at}:30.000Z`,
        exitReason: "completed",
      });
      expect(await outcome()).toBe(line);
    }
  });

  it("carries what a heartbeat woke for into the turn history, from the turn's start when its end lacks it", async () => {
    const { board } = await society();
    const held = await board.beginTurn({
      ...turnIn(undefined, "2026-09-28T10:01:00.000Z"),
      trigger: heartbeat("held"),
    });
    await board.finishTurn({
      ...held,
      endedAt: "2026-09-28T10:02:00.000Z",
      exitReason: "completed",
    });
    const unread = await board.beginTurn({
      ...turnIn(undefined, "2026-09-28T10:03:00.000Z"),
      trigger: heartbeat("unread"),
    });
    await board.finishTurn({
      ...unread,
      endedAt: "2026-09-28T10:04:00.000Z",
      exitReason: "error",
      error: "the runner went away",
    });
    // A start that names the cause and an end that does not; a pair from before the board kept
    // it; and a pair naming a cause a later board added, which reads as none.
    const raw = async (type: string, payload: Record<string, unknown>) =>
      writeFile(
        board.paths.eventLog(),
        `${JSON.stringify({ id: ulid(), ts: clock.toISOString(), type, actor: "eng-1", payload })}\n`,
        { flag: "a" },
      );
    const [startOnly, old, later] = [ulid(), ulid(), ulid()];
    for (const [turnId, cause] of [
      [startOnly, "waiting"],
      [old, undefined],
      [later, "a cause from a later board"],
    ] as const) {
      const where = { turnId, project: "demo", trigger: "heartbeat" };
      await raw("turn.started", { ...where, ...(cause === undefined ? {} : { heartbeat: cause }) });
      await raw("turn.completed", {
        ...where,
        ...(cause === undefined || turnId === startOnly ? {} : { heartbeat: cause }),
        exitReason: "completed",
      });
    }
    expect(
      (await board.listTurns("eng-1")).map((entry) => [
        entry.turnId,
        entry.outcome,
        entry.heartbeat,
      ]),
    ).toEqual([
      [held.id, "completed", "held"],
      [unread.id, "failed", "unread"],
      [startOnly, "completed", "waiting"],
      [old, "completed", undefined],
      [later, "completed", undefined],
    ]);
    expect((await board.listTurns("eng-1")).filter((entry) => "heartbeat" in entry)).toHaveLength(
      3,
    );
  });

  it("counts a closed thread's posts toward no heartbeat, while its conversation still reads them", async () => {
    const { board } = await society();
    const task = await board.createTask(USER, {
      project: "demo",
      title: "build",
      stages: [{ name: "build", agent: "eng-1" }],
    });
    const topic = await board.openThread(ENG, { channel: "demo/dev", title: "which library?" });
    const open = await board.openThread(ENG, { channel: "demo/dev", title: "and the date?" });
    // A front desk, in no project, takes part in the task's thread from the society scope, where
    // the user's posts ask it for a turn.
    const FRONT: Actor = { name: "concierge-1", role: "concierge" };
    await board.addAgent(USER, { name: FRONT.name, role: FRONT.role, cli: "claude" });
    await board.postMessage(FRONT, { thread_id: task.id, body: "who takes this?" });
    const inTask = await board.postMessage(USER, { thread_id: task.id, body: "the spec" });
    await board.postMessage(REV, { thread_id: topic.id, body: "try zod" });
    await board.postMessage(REV, { thread_id: open.id, body: "next week" });
    await board.postMessage(REV, { thread_id: open.id, body: "or the week after" });
    const stillOpen = { scope: "demo", thread: open.id, channel: null, place: null, count: 2 };
    expect(await board.unreadByConversation(ENG)).toEqual([
      { scope: "demo", thread: task.id, channel: null, place: null, count: 2 },
      { scope: "demo", thread: topic.id, channel: null, place: null, count: 1 },
      stillOpen,
    ]);
    expect(await board.unreadByConversation(FRONT)).toEqual([
      { scope: "society", thread: task.id, channel: null, place: null, count: 1 },
    ]);

    // A task's thread closes with its task, a topic's when someone closes it; only the thread
    // still open asks for a turn, in a project and outside it.
    await board.updateTask(USER, { task_id: task.id, status: "abandoned" });
    await board.closeThread(REV, { thread_id: topic.id, summary: "zod it is." });
    expect(await board.unreadByConversation(ENG)).toEqual([stillOpen]);
    expect(await board.unreadByConversation(FRONT)).toEqual([]);
    // A wake queued before the close still runs there and reads what it missed.
    expect(
      (
        await board.readDigest({ ...ENG, scope: "demo", thread: task.id }, { advance: false })
      ).messages.map((m) => m.id),
    ).toContain(inTask.id);
  });

  it("counts a task's thread for whoever its stage is for, and for its creator a post asking the user", async () => {
    const { board } = await society();
    const ENG2: Actor = { name: "eng-2", role: "engineer" };
    await board.addAgent(USER, { ...ENG2, cli: "claude", memberships: ["demo"] });
    const unread = async (actor: Actor, thread: Ulid): Promise<number> =>
      (await board.unreadByConversation(actor)).find((entry) => entry.thread === thread)?.count ??
      0;
    // rev-1 files it, eng-1 builds, and eng-2's check waits for a holder.
    const task = await board.createTask(REV, {
      project: "demo",
      title: "build",
      stages: [
        { name: "build", agent: "eng-1" },
        { name: "check", agent: "eng-2" },
      ],
    });
    await board.claimTask(ENG, { task_id: task.id });
    await board.advanceTask(ENG, { task_id: task.id, note: "Built." });
    const topic = await board.openThread(ENG, { channel: "demo/dev", title: "which cache?" });

    // While nobody holds the stage, a post asks a turn of whoever may take it, not of the earlier
    // holder or the creator, who read it at their next turn there.
    await board.postMessage(USER, { thread_id: task.id, body: "Is the cache warm?" });
    expect(await unread(ENG2, task.id)).toBe(1);
    expect(await unread(ENG, task.id)).toBe(0);
    expect(await unread(REV, task.id)).toBe(0);
    expect(
      (
        await board.readDigest({ ...REV, scope: "demo", thread: task.id }, { advance: false })
      ).messages.map((m) => m.body),
    ).toEqual(["Built.\n", "Is the cache warm?\n"]);

    // Held, it asks the holder's; a post asking the user asks the creator's too.
    await board.claimTask(ENG2, { task_id: task.id });
    await board.postMessage(ENG, { thread_id: task.id, body: "@user ship it today?" });
    expect(await unread(ENG2, task.id)).toBe(2);
    expect(await unread(REV, task.id)).toBe(1);
    expect(await unread(ENG, task.id)).toBe(0);

    // A mention asks whoever it names, wherever the stage is.
    await board.postMessage(ENG2, { thread_id: task.id, body: "@eng-1 which flag?" });
    expect(await unread(ENG, task.id)).toBe(1);
    expect(await unread(REV, task.id)).toBe(1);

    // A topic's thread asks every participant, as before.
    await board.postMessage(ENG2, { thread_id: topic.id, body: "the shared one" });
    await board.postMessage(REV, { thread_id: topic.id, body: "or a fresh one" });
    expect(await unread(ENG, topic.id)).toBe(2);
    expect(await unread(ENG2, topic.id)).toBe(1);

    // A blocked task's stage wakes nobody by itself, but a post in its thread still asks a turn of
    // whoever may take it, and of nobody else.
    const later = await board.createTask(REV, {
      project: "demo",
      title: "ship",
      stages: [{ name: "ship", agent: "eng-1" }],
    });
    await board.updateTask(REV, { task_id: later.id, blocked_by: [task.id] });
    await board.postMessage(ENG2, { thread_id: later.id, body: "Waiting on the check." });
    expect(await unread(ENG, later.id)).toBe(1);
    expect(await unread(REV, later.id)).toBe(0);
  });

  it("counts a top-level post in a project's channel for whoever it asks, and for everyone else once a day old", async () => {
    const { board } = await society();
    const ENG2: Actor = { name: "eng-2", role: "engineer" };
    await board.addAgent(USER, { ...ENG2, cli: "claude", memberships: ["demo"] });
    const FRONT: Actor = { name: "concierge-1", role: "concierge" };
    await board.addAgent(USER, { ...FRONT, cli: "claude" });
    const STEWARD: Actor = { name: "steward-1", role: "steward" };
    await board.addAgent(USER, { ...STEWARD, cli: "claude" });
    await board.subscribe(ENG, { channel: "demo/dev" });
    // Outside the project, a society role that follows its general reads it in the society scope.
    await board.subscribe(STEWARD, { channel: "demo/general" });
    const unread = async (actor: Actor) =>
      (await board.unreadByConversation(actor)).map(({ scope, thread, channel, place, count }) => [
        scope,
        thread ?? channel ?? place,
        count,
      ]);
    const topic = await board.openThread(ENG, { channel: "demo/general", title: "which cache?" });

    // Fresh, in general and in a workstream's channel alike, a post asks a turn of whoever it
    // mentions and of nobody else; the user's asks the front desk's, outside the project.
    await board.postMessage(REV, { channel: "demo/general", body: "the build is green" });
    await board.postMessage(REV, { channel: "demo/dev", body: "the release plan" });
    await board.postMessage(REV, { channel: "demo/general", body: "@eng-2 the date?" });
    await board.postMessage(USER, { channel: "demo/general", body: "what is next?" });
    // A thread's post and the society's general count as before.
    await board.postMessage(REV, { thread_id: topic.id, body: "the shared one" });
    await board.postMessage(REV, { channel: "general", body: "the society's build is green" });
    expect(await unread(ENG)).toEqual([["demo", topic.id, 1]]);
    expect(await unread(ENG2)).toEqual([["demo", null, 1]]);
    expect(await unread(FRONT)).toEqual([
      ["society", "demo", 1],
      ["society", null, 1],
    ]);
    expect(await unread(STEWARD)).toEqual([["society", null, 1]]);
    // Each is in the digest all the same, read at the next turn there.
    const home = { ...ENG, scope: "demo" };
    expect((await board.readDigest(home, { advance: false })).messages.map((m) => m.body)).toEqual([
      "the build is green\n",
      "@eng-2 the date?\n",
      "what is next?\n",
      "the society's build is green\n",
    ]);

    // A day after, every post still unread asks a turn of every reader it reaches.
    clock = new Date(clock.getTime() + 24 * 3_600_000 - 1);
    expect(await unread(ENG)).toEqual([["demo", topic.id, 1]]);
    expect(await unread(STEWARD)).toEqual([["society", null, 1]]);
    clock = new Date(clock.getTime() + 1);
    expect(await unread(ENG)).toEqual([
      ["demo", null, 3],
      ["demo", "dev", 1],
      ["demo", topic.id, 1],
    ]);
    expect(await unread(ENG2)).toEqual([["demo", null, 3]]);
    expect(await unread(FRONT)).toEqual([
      ["society", "demo", 1],
      ["society", null, 1],
    ]);
    expect(await unread(STEWARD)).toEqual([
      ["society", "demo", 3],
      ["society", null, 1],
    ]);

    // A turn there reads them, and they ask nothing more of anyone it read them for.
    await board.readDigest(home, { advance: true });
    await board.readDigest({ ...home, channel: "dev" }, { advance: true });
    expect(await unread(ENG)).toEqual([["demo", topic.id, 1]]);
    expect(await unread(ENG2)).toEqual([["demo", null, 3]]);
  });

  it("reads the posts a home has read already, newest kept, and moves no cursor", async () => {
    const { board } = await society();
    const ENG2: Actor = { name: "eng-2", role: "engineer" };
    await board.addAgent(USER, { ...ENG2, cli: "claude", memberships: ["demo"] });
    const STEWARD: Actor = { name: "steward-1", role: "steward" };
    await board.addAgent(USER, { ...STEWARD, cli: "claude" });
    await board.subscribe(ENG, { channel: "demo/dev" });
    await board.subscribe(STEWARD, { channel: "demo/general" });
    const topic = await board.openThread(ENG, { channel: "demo/general", title: "which cache?" });
    const home = { ...ENG, scope: "demo" };
    const recent = async (
      actor: Actor & { scope: string },
      since: Date,
      limit = 10,
    ): Promise<string[]> =>
      (await board.readRecentlyRead(actor, { since, limit })).map((m) => m.body.trim());
    const start = clock;

    await board.postMessage(REV, { channel: "demo/general", body: "an hour before" });
    clock = new Date(clock.getTime() + 3_600_000);
    const hourLater = clock;
    await board.postMessage(REV, { channel: "demo/general", body: "@eng-2 the date?" });
    await board.postMessage(ENG, { channel: "demo/general", body: "my own post" });
    await board.postMessage(REV, { channel: "demo/dev", body: "the release plan" });
    await board.postMessage(REV, { channel: "demo/dev", body: "@eng-1 answer this in dev" });
    await board.postMessage(REV, { thread_id: topic.id, body: "the shared one" });
    await board.postMessage(REV, { channel: "general", body: "the society's build is green" });
    await board.writeKnowledge(REV, {
      project: "demo",
      topic: "cache",
      body: "Warm.",
      revision: 0,
    });
    await board.postMessage(USER, { channel: "demo/general", body: "what is next?" });
    // Nothing read yet, so nothing to show.
    expect(await recent(home, start)).toEqual([]);

    // A turn at home reads general's posts, the news, and the notice.
    expect((await board.readDigest(home, { advance: true })).messages).toHaveLength(5);
    await board.postMessage(REV, { channel: "demo/general", body: "not read yet" });

    // What it read in general, but the news and the notice: not its own post, another channel's,
    // a thread's, or one it has not read. The newest are kept, and none older than the time given.
    expect(await recent(home, start)).toEqual([
      "an hour before",
      "@eng-2 the date?",
      "what is next?",
    ]);
    expect(await recent(home, hourLater)).toEqual(["@eng-2 the date?", "what is next?"]);
    expect(await recent(home, start, 1)).toEqual(["what is next?"]);

    // Showing them moves no cursor: the unread post stays unread, and the one that asks eng-2
    // still counts for eng-2.
    const cursors = await readFile(board.paths.agentCursors("eng-1"), "utf8");
    const unread = await board.unreadByConversation(ENG);
    await recent(home, start);
    expect(await readFile(board.paths.agentCursors("eng-1"), "utf8")).toBe(cursors);
    expect(await board.unreadByConversation(ENG)).toEqual(unread);
    expect(
      (await board.readDigest(home, { advance: false })).messages.map((m) => m.body.trim()),
    ).toEqual(["not read yet"]);
    expect(
      (await board.readDigest({ ...ENG2, scope: "demo" }, { advance: false })).messages.map((m) =>
        m.body.trim(),
      ),
    ).toContain("@eng-2 the date?");
    expect(
      (await board.unreadByConversation(ENG2)).find((each) => each.scope === "demo")?.count,
    ).toBe(1);

    // A society role's home reads the society's general alone, not a project's channels it follows,
    // which a conversation of their own reads.
    const stewardHome = { ...STEWARD, scope: "society" };
    await board.readDigest({ ...stewardHome, place: "demo" }, { advance: true });
    expect((await board.readDigest(stewardHome, { advance: true })).messages).toHaveLength(1);
    expect(await recent(stewardHome, start)).toEqual(["the society's build is green"]);

    // An archived place's posts are filed at home from then on, though the home never read them: a
    // channel's, and a project's seen from the society.
    await board.archiveChannel(USER, { channel: "demo/dev", reason: "shipped" });
    expect(await recent(home, start)).toEqual([
      "an hour before",
      "@eng-2 the date?",
      "what is next?",
    ]);
    await board.archiveProject(USER, { project: "demo", reason: "done" });
    expect(await recent(stewardHome, start)).toEqual(["the society's build is green"]);
  });

  it("counts no knowledge topic's notice toward a heartbeat, in a project or the society", async () => {
    const { board } = await society();
    const STEW: Actor = { name: "stew", role: "steward" };
    await board.addAgent(USER, { ...STEW, cli: "claude" });
    // A project's posts count at once, so only the notice's own rule keeps it out.
    const home = async (actor: Actor, scope: string): Promise<number> =>
      (await board.unreadByConversation(actor, { channelPostWaitMs: 0 })).find(
        (entry) =>
          entry.scope === scope &&
          entry.thread === null &&
          entry.channel === null &&
          entry.place === null,
      )?.count ?? 0;
    await board.writeKnowledge(REV, {
      project: "demo",
      topic: "cache",
      body: "Warm.",
      revision: 0,
    });
    await board.writeKnowledge(REV, {
      project: "demo",
      topic: "cache",
      body: "Cold.",
      revision: 1,
    });
    await board.removeKnowledge(REV, { project: "demo", topic: "cache" });
    await board.writeKnowledge(USER, {
      project: null,
      topic: "style",
      body: "Short.",
      revision: 0,
    });
    expect(await home(ENG, "demo")).toBe(0);
    expect(await home(STEW, "society")).toBe(0);
    // The notices stay in the digest, read at the next turn.
    expect(
      (await board.readDigest({ ...ENG, scope: "demo" }, { advance: false })).messages.map(
        (m) => m.notice?.action,
      ),
    ).toEqual(["written", "updated", "removed", "written"]);

    await board.postMessage(REV, { channel: "demo/general", body: "the cache is cold" });
    await board.postMessage(ENG, { channel: "general", body: "the style guide is short" });
    expect(await home(ENG, "demo")).toBe(1);
    expect(await home(STEW, "society")).toBe(1);
  });

  it("files a channel's posts beside general in a conversation of its own, until it is archived", async () => {
    const { board } = await society();
    await board.subscribe(ENG, { channel: "demo/dev" });
    const inGeneral = await board.postMessage(REV, {
      channel: "demo/general",
      body: "@eng-1 a general question",
    });
    const inDev = await board.postMessage(REV, { channel: "demo/dev", body: "the release plan" });
    const asked = await board.postMessage(REV, { channel: "demo/dev", body: "@eng-1 the date?" });
    const ids = async (channel?: string): Promise<Ulid[]> =>
      (
        await board.readDigest(
          { ...ENG, scope: "demo", ...(channel === undefined ? {} : { channel }) },
          { advance: false },
        )
      ).messages.map((m) => m.id);

    // General's posts are the home conversation's; each other channel's are its own.
    expect(await ids()).toEqual([inGeneral.id]);
    expect(await ids("dev")).toEqual([inDev.id, asked.id]);
    // The society's news is a general conversation's to read, never a channel's.
    const news = await board.postMessage(REV, { channel: "general", body: "the build is green" });
    expect(await ids("dev")).toEqual([inDev.id, asked.id]);
    expect(await ids()).toEqual([inGeneral.id, news.id]);
    // Each counts toward the heartbeat where it is filed, but the post that asks nothing of eng-1.
    expect(await board.unreadByConversation(ENG)).toEqual([
      { scope: "demo", thread: null, channel: null, place: null, count: 1 },
      { scope: "demo", thread: null, channel: "dev", place: null, count: 1 },
    ]);

    // A channel token reads its channel, and its turn moves that conversation's cursor alone.
    const actor = board.resolveToken(
      board.issueTurnToken("eng-1", "engineer", 60_000, "demo", "#dev"),
    );
    expect(actor).toEqual({ ...ENG, scope: "demo", channel: "dev" });
    await board.setDigestCursor("eng-1", "demo", inDev.id, "#dev");
    expect(await ids("dev")).toEqual([asked.id]);
    expect(await ids()).toEqual([inGeneral.id, news.id]);

    // Sessions and last turns are kept beside the home's, and count toward the scope's latest.
    await board.writeSession("eng-1", "demo", "claude", "dev-session", "pod", "#dev");
    expect(await board.readSessions("eng-1", "demo", "#dev")).toEqual({
      claude: "dev-session",
      runner: "pod",
    });
    expect(await board.readSessions("eng-1", "demo")).toEqual({});
    const turn = await board.beginTurn({
      ...turnIn(undefined, "2026-09-28T10:01:00.000Z"),
      channel: "dev",
      session: "dev-session",
    });
    await board.finishTurn({
      ...turn,
      endedAt: "2026-09-28T10:02:00.000Z",
      exitReason: "completed",
    });
    expect((await board.readLastTurn("eng-1", "demo", "#dev"))?.session).toBe("dev-session");
    expect(await board.readLastTurn("eng-1", "demo")).toBeNull();
    expect((await board.readLatestTurn("eng-1", "demo"))?.channel).toBe("dev");
    expect((await board.listTurns("eng-1")).map((entry) => entry.channel)).toEqual(["dev"]);

    // Archived, the channel's conversation has ended: what it left unread is the home's.
    await board.archiveChannel(USER, { channel: "demo/dev", reason: "shipped" });
    expect(await ids("dev")).toEqual([]);
    expect(await ids()).toContain(asked.id);
    expect(await board.channelOpen("demo/dev")).toBe(false);
    expect(await board.channelOpen("demo/general")).toBe(true);
  });

  it("files a project's channels in a conversation of their own for a citizen outside it, until it is archived", async () => {
    const { board } = await society();
    await board.addProject(USER, { slug: "lab", channels: ["general", "dev"] });
    // The front desk, a society role, reads every post by the user that names nobody, in every
    // project's channels.
    await board.addAgent(USER, { name: "concierge-1", role: "concierge", cli: "claude" });
    const FRONT: Actor = { name: "concierge-1", role: "concierge" };
    const demoGeneral = await board.postMessage(USER, { channel: "demo/general", body: "demo?" });
    const demoDev = await board.postMessage(USER, { channel: "demo/dev", body: "demo's dev?" });
    const labDev = await board.postMessage(USER, { channel: "lab/dev", body: "lab's dev?" });
    const inSociety = await board.postMessage(USER, { channel: "general", body: "the society?" });
    const topic = await board.openThread(REV, { channel: "lab/general", title: "the logo" });
    const inTopic = await board.postMessage(USER, { thread_id: topic.id, body: "which logo?" });
    const ids = async (actor: Actor, where: { place?: string; thread?: Ulid } = {}) =>
      (
        await board.readDigest({ ...actor, scope: "society", ...where }, { advance: false })
      ).messages.map((m) => m.id);

    // Each project's channels, general and workstreams alike, are one conversation; no project's
    // posts reach another's, the society's home, or a thread.
    expect(await ids(FRONT, { place: "demo" })).toEqual([demoGeneral.id, demoDev.id]);
    expect(await ids(FRONT, { place: "lab" })).toEqual([labDev.id]);
    expect(await ids(FRONT)).toEqual([inSociety.id]);
    expect(await ids(FRONT, { thread: topic.id })).toEqual([inTopic.id]);
    expect(await board.unreadByConversation(FRONT)).toEqual(
      expect.arrayContaining([
        { scope: "society", thread: null, channel: null, place: null, count: 1 },
        { scope: "society", thread: null, channel: null, place: "demo", count: 2 },
        { scope: "society", thread: null, channel: null, place: "lab", count: 1 },
        { scope: "society", thread: topic.id, channel: null, place: null, count: 1 },
      ]),
    );

    // A citizen mentioned in a project it is not in reads that project's post there, and the news
    // of the society's channels it follows only in a general conversation.
    const news = await board.postMessage(REV, { channel: "general", body: "the build is green" });
    const asked = await board.postMessage(REV, { channel: "lab/general", body: "@eng-1 a look?" });
    expect(await ids(ENG, { place: "lab" })).toEqual([asked.id]);
    expect(await ids(ENG)).toEqual([inSociety.id, news.id]);

    // The conversation's token reads it, and its turn moves its cursor alone.
    const actor = board.resolveToken(
      board.issueTurnToken("concierge-1", "concierge", 60_000, "society", "~demo"),
    );
    expect(actor).toEqual({ ...FRONT, scope: "society", place: "demo" });
    await board.setDigestCursor("concierge-1", "society", demoGeneral.id, "~demo");
    expect(await ids(FRONT, { place: "demo" })).toEqual([demoDev.id]);
    expect(await ids(FRONT, { place: "lab" })).toEqual([labDev.id]);
    expect(await ids(FRONT)).toEqual([inSociety.id, news.id]);

    // Sessions and last turns are kept beside the home's, and count toward the scope's latest.
    await board.writeSession("concierge-1", "society", "claude", "lab-session", "runner-1", "~lab");
    expect(await board.readSessions("concierge-1", "society", "~lab")).toEqual({
      claude: "lab-session",
      runner: "runner-1",
    });
    expect(await board.readSessions("concierge-1", "society")).toEqual({});
    await expect(
      stat(
        path.join(
          dir,
          "agents",
          "concierge-1",
          "projects",
          "society",
          "places",
          "lab",
          "sessions.json",
        ),
      ),
    ).resolves.toBeDefined();
    const turn = await board.beginTurn({
      ...turnIn(undefined, "2026-09-28T10:01:00.000Z"),
      agent: "concierge-1",
      project: "society",
      place: "lab",
      session: "lab-session",
    });
    await board.finishTurn({
      ...turn,
      endedAt: "2026-09-28T10:02:00.000Z",
      exitReason: "completed",
    });
    expect((await board.readLastTurn("concierge-1", "society", "~lab"))?.session).toBe(
      "lab-session",
    );
    expect(await board.readLastTurn("concierge-1", "society")).toBeNull();
    expect((await board.readLatestTurn("concierge-1", "society"))?.place).toBe("lab");
    expect((await board.listTurns("concierge-1")).map((entry) => entry.place)).toEqual(["lab"]);

    // A cron set from that conversation fires there, and the archive ends it.
    const cron = await board.createCron(
      { ...FRONT, scope: "society", place: "lab" },
      { title: "Check lab", note: "Read lab's channels.", cron: "*/30 * * * *" },
    );
    expect(cron).toMatchObject({ agent: "concierge-1", scope: "society", place: "lab" });
    expect(cron.channel).toBeUndefined();

    // Archived, the project's conversation has ended: what it left unread is the home's.
    expect(await board.conversationEnded({ kind: "place", project: "lab" })).toBe(false);
    await board.closeThread(REV, { thread_id: topic.id, summary: "The round one." });
    await board.archiveProject(USER, { project: "lab", reason: "done" });
    expect(await board.conversationEnded({ kind: "place", project: "lab" })).toBe(true);
    expect((await board.readCron(cron.id)).ended?.reason).toBe("project lab was archived");
    expect(await ids(FRONT, { place: "lab" })).toEqual([]);
    // The board's notice of the archive, in the society's general, is the home's too.
    const home = await ids(FRONT);
    expect(home).toEqual(expect.arrayContaining([labDev.id, inSociety.id, news.id]));
    expect(home).not.toContain(demoDev.id);
    expect(await ids(FRONT, { place: "demo" })).toEqual([demoDev.id]);
  });

  it("refuses to archive a project under a turn in a citizen's conversation of its channels", async () => {
    const { board } = await society();
    await board.addProject(USER, { slug: "lab" });
    let inFlight: TurnInFlight[] = [{ agent: "concierge-1", scope: "society", place: "lab" }];
    board.watchTurns(() => inFlight);
    await expect(
      board.archiveProject(USER, { project: "lab", reason: "done" }),
    ).rejects.toMatchObject(cut("concierge-1"));
    // A turn in the conversation of another project's channels is no cut.
    inFlight = [{ agent: "concierge-1", scope: "society", place: "demo" }];
    await board.archiveProject(USER, { project: "lab", reason: "done" });
  });

  it("lets only the user move a project, never while a task lands or a turn runs there, and records where it went", async () => {
    const { board } = await society();
    await board.addRunner(USER, "pod");
    await board.addRunner(USER, "lab-box");
    await expect(board.prepareProjectMove(USER, "demo", "pod")).rejects.toMatchObject({
      code: "INVALID_STATE",
      message: expect.stringContaining("its first turn places it"),
    });
    await board.placeProject("demo", "pod");
    const planners: Actor[] = [
      ENG,
      { name: "stew", role: "steward" },
      { name: "concierge-1", role: "concierge" },
    ];
    for (const actor of planners) {
      await expect(board.prepareProjectMove(actor, "demo", "lab-box")).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      await expect(
        board.recordProjectMove(actor, { slug: "demo", from: "pod", to: "lab-box", carried: 1 }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
    await expect(board.prepareProjectMove(USER, "demo", "pod")).rejects.toMatchObject({
      code: "INVALID_STATE",
      message: expect.stringContaining("already lives on pod"),
    });
    await expect(board.prepareProjectMove(USER, "demo", "elsewhere")).rejects.toMatchObject({
      code: "NOT_FOUND",
    });

    // A task in play moves with its branch; the checks name it, for what the new runner must offer.
    const inPlay = await board.createTask(USER, {
      project: "demo",
      title: "train",
      required_capabilities: ["gpu"],
    });
    const prepared = await board.prepareProjectMove(USER, "demo", "lab-box");
    expect(prepared.project.runner).toBe("pod");
    expect(prepared.inPlay.map((task) => [task.id, task.requiredCapabilities])).toEqual([
      [inPlay.id, ["gpu"]],
    ]);

    // A turn in any of the project's conversations refuses it, as an archive is refused.
    let inFlight: TurnInFlight[] = [{ agent: "eng-1", scope: "demo", thread: inPlay.id }];
    board.watchTurns(() => inFlight);
    await expect(board.prepareProjectMove(USER, "demo", "lab-box")).rejects.toMatchObject({
      code: "INVALID_STATE",
      message: expect.stringContaining("project demo cannot be moved while eng-1 is in a turn"),
    });
    inFlight = [{ agent: "concierge-1", scope: "society", place: "demo" }];
    await expect(board.prepareProjectMove(USER, "demo", "lab-box")).rejects.toMatchObject(
      cut("concierge-1"),
    );
    inFlight = [];

    // A task landing lands on the old runner, so the move waits until it has.
    await board.configureProject(USER, { project: "demo", on_done: "merge" });
    const landing = await board.createTask(USER, { project: "demo", title: "land" });
    await board.claimTask(ENG, { task_id: landing.id });
    await board.advanceTask(ENG, { task_id: landing.id });
    await expect(board.prepareProjectMove(USER, "demo", "lab-box")).rejects.toMatchObject({
      code: "INVALID_STATE",
      message: expect.stringContaining(`land on pod (${landing.id})`),
    });
    await board.finishCompletion(SYSTEM_ACTOR, { taskId: landing.id, ok: true, detail: "merged" });
    await board.prepareProjectMove(USER, "demo", "lab-box");

    // Recorded, the project's later turns go to the new runner, and the log says from where.
    const moved = await board.recordProjectMove(USER, {
      slug: "demo",
      from: "pod",
      to: "lab-box",
      carried: 3,
    });
    expect(moved.runner).toBe("lab-box");
    expect((await board.readProject("demo")).runner).toBe("lab-box");
    expect(await board.placeProject("demo", "pod")).toBe("lab-box");
    const logged = (await board.readEvents(null)).filter((event) => event.type === "project.moved");
    expect(logged.map((event) => [event.actor, event.payload])).toEqual([
      ["user", { slug: "demo", from: "pod", to: "lab-box", carried: 3 }],
    ]);
    // A record of a move from where the project no longer lives no longer applies.
    await expect(
      board.recordProjectMove(USER, { slug: "demo", from: "pod", to: "lab-box", carried: 3 }),
    ).rejects.toMatchObject({
      code: "INVALID_STATE",
      message: expect.stringContaining("no longer lives on pod"),
    });
  });

  it("keeps a move's repository outside the projection, and removes what a crash left as the board opens", async () => {
    const { board } = await society();
    const id = await board.openMoveRepo();
    const repository = path.join(board.moveRepos, `${id}.git`);
    expect(path.relative(board.paths.board, repository).startsWith("..")).toBe(true);
    expect(
      (await execa("git", ["rev-parse", "--is-bare-repository"], { cwd: repository })).stdout,
    ).toBe("true");
    expect(
      (await execa("git", ["config", "receive.fsckObjects"], { cwd: repository })).stdout,
    ).toBe("true");
    expect(Object.keys(await board.boardManifest()).filter((file) => file.includes(id))).toEqual(
      [],
    );
    await board.dropMoveRepo(id);
    await expect(stat(repository)).rejects.toMatchObject({ code: "ENOENT" });

    // A move never outlives the server's process.
    const left = await board.openMoveRepo();
    await Board.open(dir, { now });
    await expect(stat(path.join(board.moveRepos, `${left}.git`))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("refuses to end a conversation under another citizen's turn, but not under the caller's own", async () => {
    const { board } = await society();
    let inFlight: TurnInFlight[] = [];
    board.watchTurns(() => inFlight);

    // A topic thread closes from inside its closer's own turn there, never under another's.
    const topic = await board.openThread(ENG, { channel: "demo/dev", title: "which library?" });
    await board.postMessage(REV, { thread_id: topic.id, body: "zod" });
    inFlight = [{ agent: "rev-1", scope: "demo", thread: topic.id }];
    await expect(
      board.closeThread(ENG, { thread_id: topic.id, summary: "Zod." }),
    ).rejects.toMatchObject(cut("rev-1"));
    await board.closeThread(
      { ...REV, scope: "demo", thread: topic.id },
      {
        thread_id: topic.id,
        summary: "Zod.",
      },
    );

    // A channel's archive waits for turns in its conversation and in the threads it closes.
    const open = await board.openThread(ENG, { channel: "demo/dev", title: "release date?" });
    inFlight = [{ agent: "eng-1", scope: "demo", channel: "dev" }];
    await expect(
      board.archiveChannel(USER, { channel: "demo/dev", reason: "shipped" }),
    ).rejects.toMatchObject(cut("eng-1"));
    inFlight = [{ agent: "rev-1", scope: "demo", thread: open.id }];
    await expect(
      board.archiveChannel(USER, { channel: "demo/dev", reason: "shipped" }),
    ).rejects.toMatchObject(cut("rev-1"));
    inFlight = [{ agent: "rev-1", scope: "demo" }];
    await board.archiveChannel(USER, { channel: "demo/dev", reason: "shipped" });

    // A task ends by its holder's last advance from its own turn, and is abandoned under no turn.
    const task = await board.createTask(USER, {
      project: "demo",
      title: "build",
      stages: [{ name: "build", agent: "eng-1" }],
    });
    await board.claimTask(ENG, { task_id: task.id });
    inFlight = [{ agent: "rev-1", scope: "demo", thread: task.id }];
    await expect(board.advanceTask(ENG, { task_id: task.id })).rejects.toMatchObject(cut("rev-1"));
    inFlight = [{ agent: "eng-1", scope: "demo", thread: task.id }];
    await board.advanceTask({ ...ENG, scope: "demo", thread: task.id }, { task_id: task.id });
    expect((await board.findTask(task.id)).task.status).toBe("done");
    const dropped = await board.createTask(USER, { project: "demo", title: "drop" });
    inFlight = [{ agent: "eng-1", scope: "demo", thread: dropped.id }];
    await expect(
      board.updateTask(USER, { task_id: dropped.id, status: "abandoned" }),
    ).rejects.toMatchObject(cut("eng-1"));
    inFlight = [];
    await board.updateTask(USER, { task_id: dropped.id, status: "abandoned" });

    // A proposal is decided under no turn in its thread, and a project archived under none in it.
    await board.addAgent(USER, { name: "stew", role: "steward", cli: "claude" });
    const archive = await board.propose(
      { name: "stew", role: "steward" },
      {
        kind: "archive",
        charter: { project: "demo", reason: "Its work is done." },
        rationale: "Nothing is left in play.",
      },
    );
    inFlight = [{ agent: "stew", scope: "society", thread: archive.id }];
    await expect(board.approve(USER, { proposal_id: archive.id })).rejects.toMatchObject(
      cut("stew"),
    );
    inFlight = [{ agent: "eng-1", scope: "demo" }];
    await expect(board.approve(USER, { proposal_id: archive.id })).rejects.toMatchObject(
      cut("eng-1"),
    );
    await expect(
      board.archiveProject(USER, { project: "demo", reason: "done" }),
    ).rejects.toMatchObject(cut("eng-1"));
    inFlight = [];
    await board.approve(USER, { proposal_id: archive.id });
    expect((await board.readProject("demo")).archived).toMatchObject({ by: "user" });
  });

  it("gives a workspace left with work on no branch a closing turn at most three times", async () => {
    const { board } = await society();
    const topic = await board.openThread(ENG, { channel: "demo/dev", title: "which library?" });
    const record = (): Promise<boolean> =>
      board.recordLeftovers({
        agent: "eng-1",
        scope: "demo",
        conversation: { kind: "thread", id: topic.id },
      });
    expect([await record(), await record(), await record(), await record()]).toEqual([
      true,
      true,
      true,
      false,
    ]);
    // Another citizen's workspace in the same conversation counts on its own.
    expect(
      await board.recordLeftovers({
        agent: "rev-1",
        scope: "demo",
        conversation: { kind: "thread", id: topic.id },
      }),
    ).toBe(true);
  });

  it("lists what citizens asked the user and the user has not answered, wherever they asked", async () => {
    const { board } = await society();
    const task = await board.createTask(USER, { project: "demo", title: "survey" });
    const ask = await board.postMessage(ENG, {
      body: "@user should the survey cover A or B?",
      thread_id: task.id,
    });
    const aside = await board.postMessage(REV, { channel: "demo/general", body: "@user FYI" });
    await board.postMessage(ENG, { channel: "demo/general", body: "no mention here" });
    const requests = async () =>
      (await board.listRequests()).map((r) => [r.message.id, r.thread?.id ?? null]);
    expect(await requests()).toEqual([
      [ask.id, task.id],
      [aside.id, null],
    ]);
    // An answer in the same thread, or the same channel, settles what was asked there before it.
    await board.postMessage(USER, { body: "B, please.", thread_id: task.id });
    expect(await requests()).toEqual([[aside.id, null]]);
    await board.postMessage(USER, { channel: "demo/general", body: "noted" });
    expect(await requests()).toEqual([]);
    // A closed thread asks nothing any more.
    const later = await board.createTask(USER, { project: "demo", title: "later" });
    await board.postMessage(ENG, { body: "@user a question", thread_id: later.id });
    expect(await requests()).toHaveLength(1);
    await board.updateTask(USER, { task_id: later.id, status: "abandoned" });
    expect(await requests()).toEqual([]);

    expect(await board.hasMentioned("eng-1", "user", ask.ts)).toBe(true);
    expect(await board.hasMentioned("rev-1", "user", "2099-01-01T00:00:00.000Z")).toBe(false);
  });

  it("lets the user set a citizen's model and clear it back to the CLI's default", async () => {
    const { board } = await society();
    const set = await board.setAgentModel(USER, "eng-1", "sonnet");
    expect(set.model).toBe("sonnet");
    expect((await board.listMembers()).find((m) => m.name === "eng-1")?.model).toBe("sonnet");
    const cleared = await board.setAgentModel(USER, "eng-1", null);
    expect(cleared.model).toBeUndefined();
    expect((await board.readAgent("eng-1")).model).toBeUndefined();

    const events = (await board.readEvents(null)).filter((e) => e.type === "agent.configured");
    expect(events.map((e) => e.payload)).toEqual([
      { agent: "eng-1", model: "sonnet", previous: null },
      { agent: "eng-1", model: null, previous: "sonnet" },
    ]);

    await expect(
      board.setAgentModel({ name: "stew", role: "steward" }, "eng-1", "opus"),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(board.setAgentModel(USER, "eng-1", "opus 5")).rejects.toThrow(/one word/);
    await expect(board.setAgentModel(USER, "user", "opus")).rejects.toMatchObject({
      code: "INVALID_STATE",
    });
  });

  it("lets the user set a citizen's reasoning effort and clear it back to the model's default", async () => {
    const { board } = await society();
    const set = await board.setAgentEffort(USER, "eng-1", "xhigh");
    expect(set.effort).toBe("xhigh");
    expect((await board.listMembers()).find((m) => m.name === "eng-1")?.effort).toBe("xhigh");
    // The model stays as it was; each setting is its own.
    expect(set.model).toBeUndefined();
    const cleared = await board.setAgentEffort(USER, "eng-1", null);
    expect(cleared.effort).toBeUndefined();
    expect((await board.readAgent("eng-1")).effort).toBeUndefined();

    const events = (await board.readEvents(null)).filter((e) => e.type === "agent.configured");
    expect(events.map((e) => e.payload)).toEqual([
      { agent: "eng-1", effort: "xhigh", previous: null },
      { agent: "eng-1", effort: null, previous: "xhigh" },
    ]);

    await expect(
      board.setAgentEffort({ name: "stew", role: "steward" }, "eng-1", "high"),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(board.setAgentEffort(USER, "eng-1", "very high")).rejects.toThrow(
      /one lowercase word/,
    );
    await expect(board.setAgentEffort(USER, "eng-1", "High")).rejects.toThrow(/one lowercase word/);
    await expect(board.setAgentEffort(USER, "user", "high")).rejects.toMatchObject({
      code: "INVALID_STATE",
    });
  });

  it("lets the user switch a citizen's CLI only where every runner its turns need offers it", async () => {
    const { board } = await society();
    await expect(
      board.setAgentCli({ name: "stew", role: "steward" }, "eng-1", { cli: "codex" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(board.setAgentCli(USER, "user", { cli: "codex" })).rejects.toThrow(
      "user takes no turns, so it has no CLI to switch",
    );
    await expect(board.setAgentCli(USER, "eng-1", { cli: "claude" })).rejects.toThrow(
      "eng-1 runs on claude already",
    );
    await expect(
      board.setAgentCli(USER, "eng-1", { cli: "codex", model: "two words" }),
    ).rejects.toThrow(/one word/);
    await expect(
      board.setAgentCli(USER, "eng-1", { cli: "codex", effort: "High" }),
    ).rejects.toThrow(/one lowercase word/);

    // With no pin, its work outside projects goes to any runner with the CLI, so one must have it.
    const refused = (reason: string) =>
      expect(board.setAgentCli(USER, "eng-1", { cli: "codex" })).rejects.toMatchObject({
        code: "INVALID_STATE",
        message: `eng-1 cannot switch to codex: ${reason}`,
      });
    await refused("no runner offers it");
    // A pinned runner must offer it, as last reported, and so must the runner each project lives on.
    await board.addRunner(USER, "laptop");
    await board.setAgentRunner(USER, "eng-1", "laptop");
    await refused("its work outside projects runs on runner laptop, which has reported no CLI");
    await board.addRunner(USER, "mini");
    await board.markRunner("mini", { status: "connected", clis: ["claude"] });
    await board.setAgentRunner(USER, "eng-1", "mini");
    await board.placeProject("demo", "mini");
    await refused(
      "its work outside projects runs on runner mini, which offers only claude; demo lives on runner mini, which offers only claude",
    );
    await board.addRunner(USER, "pod");
    await board.markRunner("pod", { status: "disconnected", clis: ["claude", "codex"] });
    await board.setAgentRunner(USER, "eng-1", "pod");
    await refused("demo lives on runner mini, which offers only claude");
    expect((await board.readAgent("eng-1")).cli).toBe("claude");

    // rev-1 is on codex in demo, on mini, which offers claude.
    const ran = await board.beginTurn({
      agent: "rev-1",
      project: "demo",
      runner: "mini",
      cli: "codex",
      session: "c-0",
      trigger: { kind: "mention", from: "user", fromUser: true, reason: "asked" },
      startedAt: clock.toISOString(),
      endedAt: null,
      exitReason: null,
      status: null,
      error: null,
      usage: null,
      costUsd: 0,
      toolCalls: 0,
      model: "gpt-5.5",
    });
    await board.finishTurn({ ...ran, endedAt: clock.toISOString(), exitReason: "completed" });
    expect((await board.listMembers()).find((m) => m.name === "rev-1")?.lastModel).toBe("gpt-5.5");
    await board.setAgentModel(USER, "rev-1", "gpt-5.5");
    await board.setAgentEffort(USER, "rev-1", "xhigh");
    const task = await board.createTask(USER, { project: "demo", title: "t" });
    const held = await board.claimTask(REV, { task_id: task.id });
    await board.writeSession("rev-1", "demo", "codex", "c-1", "mini");
    await board.writeSession("rev-1", "demo", "claude", "a-1", "mini", task.id);
    await board.writeSession("rev-1", "demo", "codex", "c-2", "mini", task.id);
    await board.writeSession("rev-1", "demo", "antigravity", "g-1", "mini", task.id);
    await board.endSession("rev-1", "demo", "codex", "mini", "#dev");
    await board.writeSession("rev-1", "society", "codex", "c-3", "pod");
    await board.writeSession("eng-1", "demo", "claude", "a-2", "mini");

    // Not given, the model and the effort go back to the new CLI's defaults.
    const switched = await board.setAgentCli(USER, "rev-1", { cli: "claude" });
    expect(switched).toMatchObject({ cli: "claude" });
    expect(switched.model).toBeUndefined();
    expect(switched.effort).toBeUndefined();
    // What its last turn ran on codex is not its model on claude.
    const member = (await board.listMembers()).find((m) => m.name === "rev-1");
    expect(member).toMatchObject({ cli: "claude" });
    expect(member?.lastModel).toBeUndefined();
    // No conversation keeps a session to resume, and each still names the runner it began on.
    expect(await board.readSessions("rev-1", "demo")).toEqual({ runner: "mini" });
    expect(await board.readSessions("rev-1", "demo", task.id)).toEqual({ runner: "mini" });
    expect(await board.readSessions("rev-1", "demo", "#dev")).toEqual({ runner: "mini" });
    expect(await board.readSessions("rev-1", "society")).toEqual({ runner: "pod" });
    expect(await board.readSessions("eng-1", "demo")).toEqual({ claude: "a-2", runner: "mini" });
    // The stage it holds keeps its lease.
    expect(await board.getTask(USER, { task_id: task.id })).toMatchObject({
      claimedBy: "rev-1",
      leaseExpiresAt: held.leaseExpiresAt,
    });

    // Back to codex once mini reports it.
    const back = { cli: "codex", model: "gpt-5.5", effort: "high" } as const;
    await expect(board.setAgentCli(USER, "rev-1", back)).rejects.toThrow(
      "rev-1 cannot switch to codex: demo lives on runner mini, which offers only claude",
    );
    await board.markRunner("mini", { clis: ["claude", "codex"] });
    // A sessions.json it cannot read stops the switch before the record changes, so it can go again.
    const unreadable = path.join(dir, "agents", "rev-1", "projects", "demo", "sessions.json");
    const kept = await readFile(unreadable, "utf8");
    await writeFile(unreadable, '{"claude": 5}');
    await expect(
      board.setAgentCli(USER, "rev-1", { cli: "codex", model: "gpt-5.5" }),
    ).rejects.toThrow(/expected string, received number/);
    expect((await board.readAgent("rev-1")).cli).toBe("claude");
    await writeFile(unreadable, kept);
    expect(await board.setAgentCli(USER, "rev-1", back)).toMatchObject(back);
    const events = (await board.readEvents(null)).filter(
      (e) => e.type === "agent.configured" && "cli" in e.payload,
    );
    expect(events.map((e) => [e.actor, e.payload])).toEqual([
      [
        "user",
        {
          agent: "rev-1",
          cli: "claude",
          model: null,
          effort: null,
          previous: { cli: "codex", model: "gpt-5.5", effort: "xhigh" },
          sessions: 3,
        },
      ],
      [
        "user",
        {
          agent: "rev-1",
          cli: "codex",
          model: "gpt-5.5",
          effort: "high",
          previous: { cli: "claude", model: null, effort: null },
          sessions: 0,
        },
      ],
    ]);
  });

  it("treats claims as leases: expired ones can be taken over and are released by the sweep", async () => {
    const { board } = await society();
    const task = await board.createTask(USER, { project: "demo", title: "t" });
    await board.claimTask(ENG, { task_id: task.id });
    clock = new Date(clock.getTime() + 61_000);
    const taken = await board.claimTask(REV, { task_id: task.id });
    expect(taken.claimedBy).toBe("rev-1");
    clock = new Date(clock.getTime() + 61_000);
    const expired = await board.expireLeases();
    expect(expired.map((t) => t.id)).toEqual([task.id]);
    const reopened = await board.getTask(USER, { task_id: task.id });
    expect(reopened.status).toBe("open");
    expect(reopened.claimedBy).toBeUndefined();
    expect((await board.readEvents(null)).filter((e) => e.type === "lease.expired")).toHaveLength(
      2,
    );
  });

  it("keeps a holder's lease while its cron in the task's thread is pending, then a lease from its pause or end", async () => {
    // The board's own lease, thirty minutes.
    const { board } = await society({});
    const sweep = async (minutes: number): Promise<void> => {
      for (let i = 0; i < minutes; i += 1) {
        clock = new Date(clock.getTime() + 60_000);
        await board.expireLeases();
      }
    };
    const holder = async (id: Ulid) => (await board.getTask(USER, { task_id: id })).claimedBy;
    const lapses = async () =>
      (await board.readEvents(null)).filter((e) => e.type === "lease.expired").length;
    const stage = (title: string) =>
      board.createTask(USER, {
        project: "demo",
        title,
        stages: [{ name: "build", agent: "eng-1" }],
      });
    const watched = await stage("watched");
    const other = await stage("watched from home");
    const inTask = { ...ENG, scope: "demo", thread: watched.id };
    await board.claimTask(inTask, { task_id: watched.id });
    await board.claimTask({ ...ENG, scope: "demo", thread: other.id }, { task_id: other.id });
    const daily = { note: "Read the run.", cron: "0 12 * * *" };
    const cron = await board.createCron(inTask, { title: "Check", ...daily });
    // A cron at the holder's home keeps nothing: that claim lapses as before.
    await board.createCron({ ...ENG, scope: "demo" }, { title: "Elsewhere", ...daily });

    await sweep(120);
    expect(await holder(watched.id)).toBe("eng-1");
    expect(await holder(other.id)).toBeUndefined();
    expect(await lapses()).toBe(1);

    // Paused, the cron leaves the holder a whole lease from then, not from the last renewal.
    await board.updateCron(inTask, { cron_id: cron.id, paused: true });
    await sweep(29);
    expect(await holder(watched.id)).toBe("eng-1");
    await sweep(1);
    expect(await holder(watched.id)).toBeUndefined();
    expect(await lapses()).toBe(2);

    // Resumed and held again, then ended: the same from its end.
    await board.updateCron(inTask, { cron_id: cron.id, paused: false });
    await board.claimTask(inTask, { task_id: watched.id });
    await sweep(50);
    await board.removeCron(inTask, { cron_id: cron.id, reason: "the run is done" });
    await sweep(29);
    expect(await holder(watched.id)).toBe("eng-1");
    await sweep(1);
    expect(await holder(watched.id)).toBeUndefined();
    expect(await lapses()).toBe(3);
  });

  it("pauses a runner, or one CLI on it apart from it, for the user alone, through a reconnect and a reopen", async () => {
    const { board } = await society();
    await board.addRunner(USER, "pod");
    // With Claude alone on the runner, a pause of Codex there could show nowhere, and is refused;
    // a resume, which clears whatever is held, is not.
    await board.markRunner("pod", { status: "connected", clis: ["claude"] });
    await expect(
      board.setRunnerPaused(USER, "pod", { paused: true, cli: "codex" }),
    ).rejects.toMatchObject({ code: "INVALID_STATE" });
    await board.setRunnerPaused(USER, "pod", { paused: false, cli: "codex" });
    const paused = await board.setRunnerPaused(USER, "pod", { paused: true, cli: "claude" });
    expect(paused.pausedClis).toEqual({ claude: { at: clock.toISOString(), by: "user" } });
    expect(paused.paused).toBeUndefined();
    await expect(board.setRunnerPaused(ENG, "pod", { paused: false })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(board.setRunnerPaused(USER, "ghost", { paused: true })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });

    // The whole runner's pause is apart from its CLI's: resuming one leaves the other.
    clock = new Date(clock.getTime() + 60_000);
    await board.setRunnerPaused(USER, "pod", { paused: true });
    // What is paused already keeps when it was paused, and logs nothing.
    await board.setRunnerPaused(USER, "pod", { paused: true, cli: "claude" });
    const both = await board.readRunner("pod");
    expect(both.paused).toEqual({ at: clock.toISOString(), by: "user" });
    expect(both.pausedClis?.claude?.at).toBe(paused.pausedClis?.claude?.at);
    await board.setRunnerPaused(USER, "pod", { paused: false });
    expect((await board.readRunner("pod")).paused).toBeUndefined();
    expect((await board.readRunner("pod")).pausedClis).toEqual(paused.pausedClis);

    // A runner reconnecting, or reporting its quota, keeps the user's pause.
    await board.markRunner("pod", { status: "connected", clis: ["claude", "codex"] });
    await board.recordQuota(
      "pod",
      "claude",
      CliQuotaSchema.parse({ observedAt: clock.toISOString(), source: "turn", status: "limited" }),
    );
    const reopened = await Board.open(dir, { now });
    expect((await reopened.readRunner("pod")).pausedClis).toEqual(paused.pausedClis);
    await reopened.setRunnerPaused(USER, "pod", { paused: false, cli: "claude" });
    expect((await reopened.readRunner("pod")).pausedClis).toBeUndefined();

    const events = (await reopened.readEvents(null)).filter((event) =>
      ["runner.paused", "runner.resumed"].includes(event.type),
    );
    expect(events.map(({ type, actor, payload }) => ({ type, actor, payload }))).toEqual([
      { type: "runner.paused", actor: "user", payload: { name: "pod", cli: "claude" } },
      { type: "runner.paused", actor: "user", payload: { name: "pod" } },
      { type: "runner.resumed", actor: "user", payload: { name: "pod" } },
      { type: "runner.resumed", actor: "user", payload: { name: "pod", cli: "claude" } },
    ]);
  });

  it("renames a runner, for the user alone, with the projects, pins, and sessions that name it, and its token", async () => {
    const { board } = await society();
    const { token } = await board.addRunner(USER, "pod");
    await board.addRunner(USER, "far");
    await board.markRunner("pod", { status: "connected", clis: ["claude", "codex"] });
    await board.setRunnerPaused(USER, "pod", { paused: true });
    await board.setRunnerPaused(USER, "pod", { paused: true, cli: "codex" });
    const quota = CliQuotaSchema.parse({
      observedAt: clock.toISOString(),
      source: "turn",
      status: "allowed",
    });
    await board.recordQuota("pod", "claude", quota);
    // A project living on it, an archived one that did, and one living elsewhere.
    await board.placeProject("demo", "pod");
    await board.addProject(USER, { slug: "old" });
    await board.placeProject("old", "pod");
    await board.archiveProject(USER, { project: "old", reason: "done" });
    await board.addProject(USER, { slug: "yard" });
    await board.placeProject("yard", "far");
    await board.pinAgent("eng-1", "pod");
    await board.pinAgent("rev-1", "far");
    // Every kind of conversation's session record that names it, and one that names another.
    const thread = await board.createTask(USER, { project: "demo", title: "build" });
    const records: Array<[string, string | undefined]> = [
      ["demo", undefined],
      ["demo", thread.id],
      ["demo", "#dev"],
      ["society", "~demo"],
    ];
    for (const [scope, part] of records) {
      await board.writeSession("eng-1", scope, "claude", `session-${part ?? scope}`, "pod", part);
    }
    await board.writeSession("rev-1", "demo", "codex", "far-session", "far");
    const projected = (name: string) => readFile(board.paths.member(name), "utf8");

    // Only the user renames, a runner the board knows, to a free name of the board's shape.
    await expect(board.renameRunner(ENG, "pod", "gpu-1")).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(board.renameRunner(USER, "ghost", "gpu-1")).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(board.renameRunner(USER, "pod", "far")).rejects.toMatchObject({
      code: "ALREADY_EXISTS",
    });
    await expect(board.renameRunner(USER, "pod", "pod")).rejects.toMatchObject({
      code: "INVALID_STATE",
    });
    await expect(board.renameRunner(USER, "pod", "Not A Name")).rejects.toMatchObject({
      code: "VALIDATION",
      message:
        '"Not A Name" is no runner name: a name is 1 to 32 lowercase letters, digits, or hyphens, starting with a letter or digit',
    });
    expect((await board.listRunners()).map((runner) => runner.name).toSorted()).toEqual([
      "far",
      "pod",
    ]);
    expect(board.resolveRunnerToken(token)).toBe("pod");

    const renamed = await board.renameRunner(USER, "pod", "gpu-1");
    expect(renamed).toMatchObject({ projects: ["demo", "old"], agents: ["eng-1"], sessions: 4 });
    // Its record keeps everything but the name: what it offers, its pauses, and its quotas.
    const before = { clis: ["claude", "codex"], quotas: { claude: quota } };
    expect(renamed.runner).toMatchObject({ name: "gpu-1", status: "connected", ...before });
    expect(renamed.runner.paused?.by).toBe("user");
    expect(Object.keys(renamed.runner.pausedClis ?? {})).toEqual(["codex"]);
    expect(await board.readRunner("gpu-1")).toEqual(renamed.runner);
    await expect(board.readRunner("pod")).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await readFile(board.paths.runner("gpu-1"), "utf8")).toContain("\n# gpu-1\n");
    expect((await board.readProject("demo")).runner).toBe("gpu-1");
    expect((await board.readProject("old")).runner).toBe("gpu-1");
    expect((await board.readProject("yard")).runner).toBe("far");
    expect((await board.readAgent("eng-1")).homeRunner).toBe("gpu-1");
    expect((await board.readAgent("rev-1")).homeRunner).toBe("far");
    expect(await projected("eng-1")).toContain("homeRunner: gpu-1");
    for (const [scope, part] of records) {
      expect(await board.readSessions("eng-1", scope, part)).toEqual({
        claude: `session-${part ?? scope}`,
        runner: "gpu-1",
      });
    }
    expect(await board.readSessions("rev-1", "demo")).toEqual({
      codex: "far-session",
      runner: "far",
    });
    // The runner's token answers to the new name, now and after a restart.
    expect(board.resolveRunnerToken(token)).toBe("gpu-1");
    const reopened = await Board.open(dir, { now });
    expect(reopened.resolveRunnerToken(token)).toBe("gpu-1");
    expect(await readFile(path.join(board.paths.state(), "runners.json"), "utf8")).not.toContain(
      '"pod"',
    );

    // One event says what the rename did; those before it keep the name they were written with.
    const events = await reopened.readEvents(null);
    expect(events.filter((event) => event.type === "runner.renamed")).toMatchObject([
      {
        actor: "user",
        payload: { from: "pod", to: "gpu-1", projects: ["demo", "old"], agents: ["eng-1"] },
      },
    ]);
    expect(events.find((event) => event.type === "runner.added")?.payload).toEqual({
      name: "pod",
    });
    // The old name is free again.
    await reopened.addRunner(USER, "pod");
  });

  it("finishes a rename cut short, after the token moved or after the new record was written", async () => {
    const { board } = await society();
    const { token } = await board.addRunner(USER, "pod");
    await board.addRunner(USER, "far");
    await board.placeProject("demo", "pod");
    const tokensFile = path.join(board.paths.state(), "runners.json");
    const stored = z
      .object({ runners: z.record(z.string(), z.object({ tokenHash: z.string() })) })
      .parse(JSON.parse(await readFile(tokensFile, "utf8"))).runners;

    // Stopped right after the token's move, as when the new record's write failed: the server
    // still answers the token as pod, and the file has it under gpu-1.
    const { pod, ...rest } = stored;
    await writeFile(tokensFile, JSON.stringify({ runners: { ...rest, "gpu-1": pod } }));
    expect(board.resolveRunnerToken(token)).toBe("pod");
    const finished = await board.renameRunner(USER, "pod", "gpu-1");
    expect(finished.runner.name).toBe("gpu-1");
    expect(board.resolveRunnerToken(token)).toBe("gpu-1");
    expect((await board.readProject("demo")).runner).toBe("gpu-1");
    await expect(board.readRunner("pod")).rejects.toMatchObject({ code: "NOT_FOUND" });

    // Stopped after the new record was written and before the old one went, then restarted: the
    // runner connected since under gpu-1, whose record is kept, and pod's goes.
    await board.markRunner("gpu-1", { status: "connected", version: "9.9.9" });
    const record = await readFile(board.paths.runner("gpu-1"), "utf8");
    await writeFile(board.paths.runner("pod"), record.replaceAll("gpu-1", "pod"));
    const reopened = await Board.open(dir, { now });
    expect((await reopened.listRunners()).map((runner) => runner.name).toSorted()).toEqual([
      "far",
      "gpu-1",
      "pod",
    ]);
    const again = await reopened.renameRunner(USER, "pod", "gpu-1");
    expect(again.runner).toMatchObject({ name: "gpu-1", status: "connected", version: "9.9.9" });
    expect((await reopened.listRunners()).map((runner) => runner.name).toSorted()).toEqual([
      "far",
      "gpu-1",
    ]);
    expect(reopened.resolveRunnerToken(token)).toBe("gpu-1");

    // A name another runner holds with a token of its own is still refused.
    await reopened.addRunner(USER, "pod");
    await expect(reopened.renameRunner(USER, "pod", "far")).rejects.toMatchObject({
      code: "ALREADY_EXISTS",
    });
  });

  it("removes a runner, for the user alone and with no project living there, clearing the pins and sessions that name it, and its token", async () => {
    const { board } = await society();
    const { token } = await board.addRunner(USER, "pod");
    await board.addRunner(USER, "far");
    await board.placeProject("demo", "far");
    await board.addProject(USER, { slug: "lab" });
    await board.placeProject("lab", "pod");
    await board.addProject(USER, { slug: "yard" });
    await board.placeProject("yard", "pod");
    await board.pinAgent("eng-1", "pod");
    await board.pinAgent("rev-1", "far");
    // Every kind of conversation's session record that names it, and one that names another.
    const thread = await board.createTask(USER, { project: "demo", title: "build" });
    const records: Array<[string, string | undefined]> = [
      ["demo", undefined],
      ["demo", thread.id],
      ["demo", "#dev"],
      ["society", "~demo"],
    ];
    for (const [scope, part] of records) {
      await board.writeSession("eng-1", scope, "claude", `session-${part ?? scope}`, "pod", part);
    }
    await board.writeSession("rev-1", "demo", "codex", "far-session", "far");
    // A record holding an Antigravity session alone.
    await board.writeSession("eng-1", "society", "antigravity", "agy-session", "pod");
    // A session ended there, whose record names the runner and holds no id.
    await board.writeSession("rev-1", "society", "codex", "ended", "pod");
    await board.dropSession("rev-1", "society", "codex", "ended");
    expect(await board.readSessions("rev-1", "society")).toEqual({ runner: "pod" });
    const projected = (name: string) => readFile(board.paths.member(name), "utf8");

    // Only the user removes, a runner the board knows, and none a project lives on.
    await expect(board.removeRunner(ENG, "pod")).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(board.removeRunner(USER, "ghost")).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(board.removeRunner(USER, "pod")).rejects.toMatchObject({
      code: "INVALID_STATE",
      message:
        "runner pod cannot be removed while lab, yard live there; move them to another runner first",
    });
    await board.archiveProject(USER, { project: "yard", reason: "done" });
    await expect(board.removeRunner(USER, "pod")).rejects.toMatchObject({
      code: "INVALID_STATE",
      message:
        "runner pod cannot be removed while lab lives there; move it to another runner first",
    });
    // A refusal changes nothing.
    expect(board.resolveRunnerToken(token)).toBe("pod");
    expect((await board.readAgent("eng-1")).homeRunner).toBe("pod");
    expect((await board.readSessions("eng-1", "demo")).runner).toBe("pod");
    expect((await board.readProject("yard")).runner).toBe("pod");

    // Once lab is archived too, nothing lives there.
    await board.archiveProject(USER, { project: "lab", reason: "done" });
    const removed = await board.removeRunner(USER, "pod");
    expect(removed).toEqual({
      name: "pod",
      projects: ["lab", "yard"],
      agents: ["eng-1"],
      sessions: 5,
    });
    await expect(board.readRunner("pod")).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await board.listRunners()).map((runner) => runner.name)).toEqual(["far"]);
    expect((await board.readProject("lab")).runner).toBeUndefined();
    expect((await board.readProject("yard")).runner).toBeUndefined();
    expect((await board.readProject("demo")).runner).toBe("far");
    // Pinned again on the next turn outside a project, as after `agent runner <name> none`.
    expect((await board.readAgent("eng-1")).homeRunner).toBeUndefined();
    expect(await projected("eng-1")).not.toContain("homeRunner");
    expect((await board.readAgent("rev-1")).homeRunner).toBe("far");
    // Each record keeps naming the runner, so the conversation's next turn elsewhere starts afresh as
    // after a move, with no session to resume; one that held no id counts for nothing.
    for (const [scope, part] of records) {
      expect(await board.readSessions("eng-1", scope, part)).toEqual({ runner: "pod" });
    }
    expect(await board.readSessions("eng-1", "society")).toEqual({ runner: "pod" });
    expect(await board.readSessions("rev-1", "society")).toEqual({ runner: "pod" });
    expect(await board.readSessions("rev-1", "demo")).toEqual({
      codex: "far-session",
      runner: "far",
    });
    // Its token answers to no runner, now and after a restart.
    expect(board.resolveRunnerToken(token)).toBeNull();
    const reopened = await Board.open(dir, { now });
    expect(reopened.resolveRunnerToken(token)).toBeNull();
    expect(await readFile(path.join(board.paths.state(), "runners.json"), "utf8")).not.toContain(
      '"pod"',
    );

    // One event says what the removal did; those before it keep the name.
    const events = await reopened.readEvents(null);
    expect(events.filter((event) => event.type === "runner.removed")).toMatchObject([
      {
        actor: "user",
        payload: { name: "pod", projects: ["lab", "yard"], agents: ["eng-1"], sessions: 5 },
      },
    ]);
    expect(events.find((event) => event.type === "runner.added")?.payload).toEqual({
      name: "pod",
    });
    // Gone, it is unknown, and its name is free for a new runner with a token of its own.
    await expect(reopened.removeRunner(USER, "pod")).rejects.toMatchObject({ code: "NOT_FOUND" });
    const { token: next } = await reopened.addRunner(USER, "pod");
    expect(next).not.toBe(token);
    expect(reopened.resolveRunnerToken(token)).toBeNull();
    expect(reopened.resolveRunnerToken(next)).toBe("pod");
  });

  it("finishes a removal cut short, after the token went or with the token left and the record gone", async () => {
    const { board } = await society();
    const { token } = await board.addRunner(USER, "pod");
    await board.addRunner(USER, "far");
    await board.pinAgent("eng-1", "pod");
    await board.writeSession("eng-1", "demo", "claude", "session-0", "pod");
    const tokensFile = path.join(board.paths.state(), "runners.json");
    const stored = z
      .object({ runners: z.record(z.string(), z.object({ tokenHash: z.string() })) })
      .parse(JSON.parse(await readFile(tokensFile, "utf8"))).runners;

    // Stopped right after the token's entry went, as when the record's removal failed: the server
    // still answers the token as pod, and the record is left.
    const { pod: _pod, ...rest } = stored;
    await writeFile(tokensFile, JSON.stringify({ runners: rest }));
    expect(board.resolveRunnerToken(token)).toBe("pod");
    const finished = await board.removeRunner(USER, "pod");
    expect(finished).toEqual({ name: "pod", projects: [], agents: ["eng-1"], sessions: 1 });
    expect(board.resolveRunnerToken(token)).toBeNull();
    await expect(board.readRunner("pod")).rejects.toMatchObject({ code: "NOT_FOUND" });

    // Restarted with the record left and its token's entry gone: the runner is still known, so the
    // removal finishes, with nothing left to clear but the record.
    await board.addRunner(USER, "gpu-1");
    const gpu = z
      .object({ runners: z.record(z.string(), z.object({ tokenHash: z.string() })) })
      .parse(JSON.parse(await readFile(tokensFile, "utf8"))).runners;
    const { "gpu-1": _left, ...without } = gpu;
    await writeFile(tokensFile, JSON.stringify({ runners: without }));
    const reopened = await Board.open(dir, { now });
    expect((await reopened.listRunners()).map((runner) => runner.name).toSorted()).toEqual([
      "far",
      "gpu-1",
    ]);
    expect(await reopened.removeRunner(USER, "gpu-1")).toEqual({
      name: "gpu-1",
      projects: [],
      agents: [],
      sessions: 0,
    });
    expect((await reopened.listRunners()).map((runner) => runner.name)).toEqual(["far"]);

    // A token's entry left with no record, which no removal of this order leaves but a hand
    // might, is still the runner's, and goes.
    const { token: spareToken } = await reopened.addRunner(USER, "spare");
    await rm(reopened.paths.runner("spare"));
    expect(reopened.resolveRunnerToken(spareToken)).toBe("spare");
    expect(await reopened.removeRunner(USER, "spare")).toMatchObject({ name: "spare" });
    expect(reopened.resolveRunnerToken(spareToken)).toBeNull();
    await expect(reopened.removeRunner(USER, "spare")).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect(
      (await reopened.readEvents(null)).filter((event) => event.type === "runner.removed"),
    ).toHaveLength(3);
  });

  it("keeps the lease of a holder the user's pause holds, then lets it lapse from at least half a lease after", async () => {
    // The board's own lease, thirty minutes.
    const { board } = await society({});
    await board.addRunner(USER, "pod");
    await board.markRunner("pod", { status: "connected", clis: ["claude", "codex"] });
    const sweep = async (minutes: number): Promise<void> => {
      for (let i = 0; i < minutes; i += 1) {
        clock = new Date(clock.getTime() + 60_000);
        await board.expireLeases();
      }
    };
    const holder = async (id: Ulid) => (await board.getTask(USER, { task_id: id })).claimedBy;
    // A project on no runner yet may start its turns on any, so no pause holds its holders.
    const early = await board.createTask(USER, { project: "demo", title: "early" });
    await board.claimTask(ENG, { task_id: early.id });
    await board.setRunnerPaused(USER, "pod", { paused: true });
    await sweep(31);
    expect(await holder(early.id)).toBeUndefined();
    await board.setRunnerPaused(USER, "pod", { paused: false });
    await board.placeProject("demo", "pod");
    const built = await board.createTask(USER, { project: "demo", title: "build" });
    const reviewed = await board.createTask(USER, { project: "demo", title: "review" });
    await board.claimTask(ENG, { task_id: built.id });
    await board.claimTask(REV, { task_id: reviewed.id });

    // Claude is paused on the project's runner: eng-1's turns there wait, rev-1's on Codex do not.
    await board.setRunnerPaused(USER, "pod", { paused: true, cli: "claude" });
    await sweep(120);
    expect(await holder(built.id)).toBe("eng-1");
    expect(await holder(reviewed.id)).toBeUndefined();

    // The runner's own pause holds Codex too.
    await board.setRunnerPaused(USER, "pod", { paused: true });
    await board.claimTask(REV, { task_id: reviewed.id });
    await sweep(120);
    expect(await holder(reviewed.id)).toBe("rev-1");

    await board.setRunnerPaused(USER, "pod", { paused: false });
    await board.setRunnerPaused(USER, "pod", { paused: false, cli: "claude" });
    await sweep(15);
    expect(await holder(built.id)).toBe("eng-1");
    expect(await holder(reviewed.id)).toBe("rev-1");
    await sweep(15);
    expect(await holder(built.id)).toBeUndefined();
    expect(await holder(reviewed.id)).toBeUndefined();
  });

  it("keeps the lease of a holder its CLI's limit holds until the reset, then lets it lapse from at least half a lease after", async () => {
    const { board } = await society({});
    await board.addRunner(USER, "pod");
    await board.markRunner("pod", { status: "connected", clis: ["claude", "codex"] });
    await board.placeProject("demo", "pod");
    const sweep = async (minutes: number): Promise<void> => {
      for (let i = 0; i < minutes; i += 1) {
        clock = new Date(clock.getTime() + 60_000);
        await board.expireLeases();
      }
    };
    const holder = async (id: Ulid) => (await board.getTask(USER, { task_id: id })).claimedBy;
    const built = await board.createTask(USER, { project: "demo", title: "build" });
    const reviewed = await board.createTask(USER, { project: "demo", title: "review" });
    await board.claimTask(ENG, { task_id: built.id });
    await board.claimTask(REV, { task_id: reviewed.id });

    // Claude on the project's runner is limited for two hours: eng-1's turns there wait, rev-1's on
    // Codex do not.
    await board.recordQuota(
      "pod",
      "claude",
      CliQuotaSchema.parse({
        observedAt: clock.toISOString(),
        source: "read",
        status: "limited",
        limitedUntil: new Date(clock.getTime() + 120 * 60_000).toISOString(),
      }),
    );
    await sweep(119);
    expect(await holder(built.id)).toBe("eng-1");
    expect(await holder(reviewed.id)).toBeUndefined();
    // Nothing of the user's pause was set for it.
    expect((await board.readRunner("pod")).pausedClis).toBeUndefined();

    // The limit lifts at its reset by itself, and the claim lapses from at least half a lease on.
    await sweep(15);
    expect(await holder(built.id)).toBe("eng-1");
    await sweep(16);
    expect(await holder(built.id)).toBeUndefined();

    // A limit with no reset holds for half an hour from its report.
    await board.claimTask(ENG, { task_id: built.id });
    await board.recordQuota(
      "pod",
      "claude",
      CliQuotaSchema.parse({ observedAt: clock.toISOString(), source: "turn", status: "limited" }),
    );
    await sweep(29);
    expect(await holder(built.id)).toBe("eng-1");
    await sweep(31);
    expect(await holder(built.id)).toBeUndefined();
  });

  it("keeps the lease of a holder its model's pool's limit holds, and lets the other pool's holder's lapse", async () => {
    const { board } = await society({});
    await board.addRunner(USER, "pod");
    await board.markRunner("pod", { status: "connected", clis: ["antigravity"] });
    await board.placeProject("demo", "pod");
    // Two engineers on Antigravity: eng-3 on a Claude model, which draws from its third-party pool,
    // and eng-4 on a Gemini model.
    for (const [name, model] of [
      ["eng-3", "claude-sonnet-4-6"],
      ["eng-4", "gemini-3.1-pro"],
    ] as const) {
      await board.addAgent(USER, {
        name,
        role: "engineer",
        cli: "antigravity",
        model,
        memberships: ["demo"],
      });
    }
    const sweep = async (minutes: number): Promise<void> => {
      for (let i = 0; i < minutes; i += 1) {
        clock = new Date(clock.getTime() + 60_000);
        await board.expireLeases();
      }
    };
    const holder = async (id: Ulid) => (await board.getTask(USER, { task_id: id })).claimedBy;
    const thirdParty = await board.createTask(USER, { project: "demo", title: "build" });
    const gemini = await board.createTask(USER, { project: "demo", title: "review" });
    await board.claimTask({ name: "eng-3", role: "engineer" }, { task_id: thirdParty.id });
    await board.claimTask({ name: "eng-4", role: "engineer" }, { task_id: gemini.id });

    // agy's third-party pool on the project's runner is spent for two hours, while its login and
    // its Gemini pool are not, as its read reports it.
    const observedAt = clock.toISOString();
    await board.recordQuota(
      "pod",
      "antigravity",
      CliQuotaSchema.parse({
        observedAt,
        source: "read",
        status: "warning",
        pools: [
          { key: "gemini", limited: false, observedAt },
          {
            key: "3p",
            limited: true,
            limitedUntil: new Date(clock.getTime() + 120 * 60_000).toISOString(),
            observedAt,
          },
        ],
      }),
    );
    await sweep(119);
    expect(await holder(thirdParty.id)).toBe("eng-3");
    expect(await holder(gemini.id)).toBeUndefined();

    // The pool's limit lifts at its reset, and the claim lapses from at least half a lease on.
    await sweep(15);
    expect(await holder(thirdParty.id)).toBe("eng-3");
    await sweep(16);
    expect(await holder(thirdParty.id)).toBeUndefined();
  });

  it("enforces role charters and the lifecycle's ends", async () => {
    const { board } = await society();
    await expect(
      board.approve(ENG, { proposal_id: "01ARZ3NDEKTSV4RRFFQ69G5FAV" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      board.createTask(ENG, {
        project: "demo",
        title: "gated",
        stages: [{ name: "check", gate: true }],
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    const task = await board.createTask(ENG, { project: "demo", title: "t" });
    expect(task.stages.map((stage) => stage.name)).toEqual(["work"]);
    await expect(board.advanceTask(ENG, { task_id: task.id })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(board.updateTask(ENG, { task_id: task.id, stage: "s1" })).rejects.toMatchObject({
      code: "VALIDATION",
    });
    await expect(board.postMessage(ENG, { channel: "demo/nope", body: "x" })).rejects.toMatchObject(
      { code: "NOT_FOUND" },
    );
    await board.claimTask(ENG, { task_id: task.id });
    await expect(board.releaseTask(REV, { task_id: task.id })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect((await board.releaseTask(ENG, { task_id: task.id })).status).toBe("open");
    await board.claimTask(ENG, { task_id: task.id });
    expect((await board.advanceTask(ENG, { task_id: task.id })).status).toBe("done");
    await expect(board.claimTask(REV, { task_id: task.id })).rejects.toMatchObject({
      code: "INVALID_TRANSITION",
    });
    const other = await board.createTask(ENG, { project: "demo", title: "u" });
    await expect(
      board.updateTask(REV, { task_id: other.id, status: "abandoned" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect((await board.updateTask(ENG, { task_id: other.id, status: "abandoned" })).status).toBe(
      "abandoned",
    );
  });

  it("runs a plan: stages advance and return, members reshape what is ahead, and gates stay guarded", async () => {
    const { board } = await society();
    for (const role of ["researcher", "editor"]) {
      await board.setRoleCharter(USER, {
        name: role,
        purpose: `A ${role}.`,
        verbs: [...MEMBER_VERBS],
        wakeTriggers: [],
      });
    }
    const lab = await board.addProject(USER, { slug: "lab" });
    expect(lab.onDone).toBe("none");
    for (const [name, role] of [
      ["res-1", "researcher"],
      ["ed-1", "editor"],
      ["ed-2", "editor"],
    ] as const) {
      await board.addAgent(USER, { name, role, cli: "claude", memberships: ["lab"] });
    }
    const RES: Actor = { name: "res-1", role: "researcher" };
    const ED1: Actor = { name: "ed-1", role: "editor" };
    const ED2: Actor = { name: "ed-2", role: "editor" };

    const task = await board.createTask(USER, {
      project: "lab",
      title: "Churn model",
      stages: [
        { name: "experiment", role: "researcher" },
        { name: "write-up", role: "researcher" },
        { name: "referee review", role: "editor", gate: true },
      ],
    });
    expect(task.stages.map((s) => `${s.id}:${s.name}:${s.gate}`)).toEqual([
      "s1:experiment:false",
      "s2:write-up:false",
      "s3:referee review:true",
    ]);
    await board.claimTask(RES, { task_id: task.id });
    await board.advanceTask(RES, { task_id: task.id, note: "baseline done" });

    // Another round is one more stage, inserted mid-flight by the researcher itself.
    const replanned = await board.planTask(RES, {
      task_id: task.id,
      stages: [
        { name: "second experiment", role: "researcher" },
        { id: "s2", name: "write-up", role: "researcher" },
        { id: "s3", name: "referee review", role: "editor", gate: true },
      ],
    });
    expect(replanned.stage).toBe("s4");
    expect(replanned.stages.map((s) => s.id)).toEqual(["s1", "s4", "s2", "s3"]);

    // The member a gate checks cannot drop, clear, add, move, or reassign one.
    const refused = [
      [
        { id: "s4", name: "second experiment" },
        { id: "s2", name: "write-up" },
      ],
      [
        { id: "s4", name: "second experiment" },
        { id: "s2", name: "write-up" },
        { id: "s3", name: "referee review", role: "editor" },
      ],
      [
        { id: "s4", name: "second experiment" },
        { id: "s2", name: "write-up" },
        { id: "s3", name: "referee review", role: "editor", gate: true },
        { name: "second opinion", gate: true },
      ],
      [
        { id: "s4", name: "second experiment" },
        { id: "s3", name: "referee review", role: "editor", gate: true },
        { id: "s2", name: "write-up" },
      ],
      [
        { id: "s4", name: "second experiment" },
        { id: "s2", name: "write-up" },
        { id: "s3", name: "referee review", role: "researcher", gate: true },
      ],
    ];
    // The refusal says how to ask, since a plain post in the thread wakes only whoever the
    // current stage is for.
    for (const stages of refused) {
      await expect(board.planTask(RES, { task_id: task.id, stages })).rejects.toMatchObject({
        code: "FORBIDDEN",
        message: expect.stringMatching(/; ask one of them in the task's thread, with a mention$/),
      });
    }
    await expect(
      board.planTask(RES, { task_id: task.id, stages: [{ id: "s1", name: "again" }] }),
    ).rejects.toMatchObject({ code: "VALIDATION" });

    // The user inserts an unassigned audit; anyone in the project may hold it.
    const audited = await board.planTask(USER, {
      task_id: task.id,
      stages: [
        { id: "s4", name: "second experiment", role: "researcher" },
        { name: "data audit" },
        { id: "s2", name: "write-up", role: "researcher" },
        { id: "s3", name: "referee review", role: "editor", gate: true },
      ],
    });
    expect(audited.stages.map((s) => s.id)).toEqual(["s1", "s4", "s5", "s2", "s3"]);
    await board.claimTask(RES, { task_id: task.id });
    await board.advanceTask(RES, { task_id: task.id });
    await board.claimTask(ED1, { task_id: task.id });
    await board.advanceTask(ED1, { task_id: task.id });
    await board.claimTask(RES, { task_id: task.id });
    await board.advanceTask(RES, { task_id: task.id });

    // The gate is an independent check: ed-1 held the audit, so ed-2 referees.
    await expect(board.claimTask(RES, { task_id: task.id })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(board.claimTask(ED1, { task_id: task.id })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await board.claimTask(ED2, { task_id: task.id });
    // Only the stage's holder or a planner sends the work back, as update_task's description says.
    await expect(board.updateTask(RES, { task_id: task.id, stage: "s2" })).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: expect.stringContaining(
        "only the holder of the current stage, the user, the steward, or the concierge",
      ),
    });
    expect(VERB_DESCRIPTIONS.update_task).toContain(
      "the current stage's holder, the user, the steward, or the concierge; anyone else asks the concierge",
    );
    const sentBack = await board.updateTask(ED2, {
      task_id: task.id,
      stage: "s2",
      note: "the write-up skips the ablation",
    });
    expect(sentBack).toMatchObject({ status: "open", stage: "s2" });
    expect(sentBack.stages.find((s) => s.id === "s2")?.completedBy).toBeUndefined();
    expect(sentBack.returned).toEqual({ from: "s3", by: "ed-2", at: expect.any(String) });
    await board.claimTask(RES, { task_id: task.id });
    const resubmitted = await board.advanceTask(RES, { task_id: task.id, note: "ablation added" });
    expect(resubmitted.returned).toBeUndefined();
    await board.claimTask(ED2, { task_id: task.id });
    const done = await board.advanceTask(ED2, { task_id: task.id });
    expect(done.status).toBe("done");

    const members = await board.listMembers();
    for (const name of ["res-1", "ed-1", "ed-2"]) {
      expect(members.find((m) => m.name === name)?.tasksDone).toBe(1);
    }
    const types = (await board.readEvents(null)).map((event) => event.type);
    expect(types).toEqual(
      expect.arrayContaining(["task.planned", "task.moved", "task.advanced", "task.completed"]),
    );
  });

  it("records a send-back on the task for as long as its rework lasts", async () => {
    const { board } = await society();
    const task = await board.createTask(USER, {
      project: "demo",
      title: "report",
      stages: [{ name: "draft" }, { name: "figures" }, { name: "check" }],
    });
    await board.advanceTask(USER, { task_id: task.id });
    await board.advanceTask(USER, { task_id: task.id });
    const back = await board.updateTask(USER, { task_id: task.id, stage: "s1", note: "redo" });
    expect(back.returned).toEqual({ from: "s3", by: "user", at: expect.any(String) });
    expect((await board.claimTask(ENG, { task_id: task.id })).returned?.from).toBe("s3");
    // Still short of the stage that returned it: the rework goes on.
    expect((await board.advanceTask(ENG, { task_id: task.id })).returned?.from).toBe("s3");
    expect((await board.advanceTask(USER, { task_id: task.id })).returned).toBeUndefined();
    await board.updateTask(USER, { task_id: task.id, stage: "s2" });
    const abandoned = await board.updateTask(USER, { task_id: task.id, status: "abandoned" });
    expect(abandoned.returned).toBeUndefined();
  });

  it("records what blocks a task, never the task itself, with the blockers before and after", async () => {
    const { board } = await society();
    const first = await board.createTask(USER, { project: "demo", title: "first" });
    const second = await board.createTask(USER, { project: "demo", title: "second" });
    await expect(
      board.updateTask(USER, { task_id: second.id, blocked_by: [second.id] }),
    ).rejects.toMatchObject({ code: "VALIDATION" });
    expect(
      (await board.updateTask(USER, { task_id: second.id, blocked_by: [first.id] })).blockedBy,
    ).toEqual([first.id]);
    await board.updateTask(USER, { task_id: second.id, blocked_by: [] });
    await board.updateTask(USER, { task_id: second.id, note: "no change to its blockers" });
    const updates = (await board.readEvents(null)).filter((event) => event.type === "task.updated");
    expect(
      updates.map((event) => [event.payload["blockedBy"], event.payload["previousBlockedBy"]]),
    ).toEqual([
      [[first.id], []],
      [[], [first.id]],
      [undefined, undefined],
    ]);
  });

  it("renames a project's display name and leaves its slug and completion effect alone", async () => {
    const { board } = await society();
    const before = await board.readProject("demo");
    const renamed = await board.configureProject(USER, { project: "demo", name: "  Demo work  " });
    expect(renamed).toMatchObject({ slug: "demo", name: "Demo work", onDone: before.onDone });
    expect((await board.readProject("demo")).name).toBe("Demo work");
    const configured = (await board.readEvents(null)).filter(
      (event) => event.type === "project.configured",
    );
    expect(configured.map((event) => event.payload)).toEqual([
      {
        slug: "demo",
        onDone: before.onDone,
        name: "Demo work",
        defaultBranch: before.defaultBranch,
        previousName: before.name,
      },
    ]);

    // Something must change, the name must say something, and the verb is the planners' alone.
    await expect(board.configureProject(USER, { project: "demo" })).rejects.toMatchObject({
      code: "VALIDATION",
    });
    await expect(board.configureProject(USER, { project: "demo", name: "   " })).rejects.toThrow(
      /expected string to have >=1 characters/,
    );
    await expect(
      board.configureProject(ENG, { project: "demo", name: "Mine" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("moves a project to another default branch, never into the board's own namespaces", async () => {
    const { board } = await society();
    const moved = await board.configureProject(USER, { project: "demo", default_branch: "trunk" });
    expect(moved).toMatchObject({ slug: "demo", defaultBranch: "trunk" });
    const configured = (await board.readEvents(null)).filter(
      (event) => event.type === "project.configured",
    );
    expect(configured.at(-1)?.payload).toMatchObject({
      defaultBranch: "trunk",
      previousDefaultBranch: "main",
    });
    for (const [refused, why] of [
      ["task/01M4D03FTQRBZ6JCCS1QNWDZ4Q", /the board's own branches/],
      ["agent/eng-1", /the board's own branches/],
      ["a..b", /not a branch name git takes/],
      ["x/", /not a branch name git takes/],
      ["y.lock", /not a branch name git takes/],
    ] as const) {
      await expect(
        board.configureProject(USER, { project: "demo", default_branch: refused }),
      ).rejects.toThrow(why);
    }
    expect((await board.readProject("demo")).defaultBranch).toBe("trunk");
  });

  it("runs completion effects: a merge project completes through the board, and a failure reopens the last stage", async () => {
    const { board } = await society();
    await expect(
      board.configureProject(ENG, { project: "demo", on_done: "merge" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    const configured = await board.configureProject(USER, { project: "demo", on_done: "merge" });
    expect(configured).toMatchObject({ onDone: "merge" });

    // Without a plan, a task gets one stage anyone in the project may take.
    const task = await board.createTask(USER, { project: "demo", title: "Add hello.txt" });
    expect(task.stages.map((s) => `${s.name}:${s.role ?? s.agent ?? "anyone"}:${s.gate}`)).toEqual([
      "work:anyone:false",
    ]);
    expect(task.onDone).toBe("merge");
    await expect(
      board.planTask(ENG, {
        task_id: task.id,
        stages: [{ id: "s1", name: "build" }],
        on_done: "none",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await board.claimTask(ENG, { task_id: task.id });
    const completing = await board.advanceTask(ENG, { task_id: task.id });
    expect(completing).toMatchObject({ status: "open", completing: true });
    await expect(board.claimTask(REV, { task_id: task.id })).rejects.toMatchObject({
      code: "INVALID_STATE",
    });

    const reopened = await board.finishCompletion(SYSTEM_ACTOR, {
      taskId: task.id,
      ok: false,
      detail: "conflict in hello.txt",
    });
    expect(reopened).toMatchObject({ status: "open", completing: false, stage: "s1" });
    expect(reopened.stages[0]?.completedBy).toBeUndefined();
    await board.claimTask(ENG, { task_id: task.id });
    await board.advanceTask(ENG, { task_id: task.id });
    const done = await board.finishCompletion(SYSTEM_ACTOR, {
      taskId: task.id,
      ok: true,
      detail: "merged",
    });
    expect(done.status).toBe("done");
    const events = await board.readEvents(null);
    expect(events.filter((e) => e.type === "task.completing")).toHaveLength(2);
    expect(events.find((e) => e.type === "task.reopened")?.payload["detail"]).toBe(
      "conflict in hello.txt",
    );
    expect(events.find((e) => e.type === "task.completed")?.payload["createdBy"]).toBe("user");
  });

  it("closes a task's open thread when the task ends, however it ends", async () => {
    const { board } = await society();
    const withThread = async (title: string, onDone?: "merge"): Promise<Ulid> => {
      const task = await board.createTask(USER, {
        project: "demo",
        title,
        stages: [{ name: "build", role: "engineer" }],
      });
      if (onDone !== undefined) {
        await board.planTask(USER, {
          task_id: task.id,
          stages: [{ id: "s1", name: "build", role: "engineer" }],
          on_done: onDone,
        });
      }
      await board.postMessage(ENG, { body: "note", thread_id: task.id });
      return task.id;
    };
    const state = async (id: Ulid): Promise<string> => (await board.readThread(id)).state;
    const lastStep = async (id: Ulid) => (await board.listThread(id)).at(-1)?.step;
    const finished = await withThread("finished");
    await board.claimTask(ENG, { task_id: finished });
    expect((await board.advanceTask(ENG, { task_id: finished })).status).toBe("done");
    expect(await state(finished)).toBe("closed");

    // A merge that fails leaves its thread open, says so there, and waits at the last stage.
    const conflicted = await withThread("conflicted", "merge");
    await board.claimTask(ENG, { task_id: conflicted });
    await board.advanceTask(ENG, { task_id: conflicted });
    const reopened = await board.finishCompletion(SYSTEM_ACTOR, {
      taskId: conflicted,
      ok: false,
      detail: "conflict in README.md",
    });
    expect(reopened).toMatchObject({ status: "open", stage: "s1", completing: false });
    expect(await state(conflicted)).toBe("open");
    expect((await board.listThread(conflicted)).at(-1)).toMatchObject({
      author: "board",
      body: expect.stringContaining("Landing failed: conflict in README.md."),
      step: { action: "reopened", stage: "s1", to: "s1" },
    });

    const merged = await withThread("merged", "merge");
    await board.claimTask(ENG, { task_id: merged });
    // A completing task is still in play, and its thread stays open until the effect lands.
    await board.advanceTask(ENG, { task_id: merged });
    expect(await state(merged)).toBe("open");
    await board.finishCompletion(SYSTEM_ACTOR, {
      taskId: merged,
      ok: true,
      detail: "merged into main at abc123",
    });
    expect(await state(merged)).toBe("closed");
    expect(await lastStep(merged)).toEqual({ action: "landed", stage: "s1", to: null });
    expect((await board.listChannel("demo/general")).map((m) => m.body)).toEqual([
      `Task ${merged} "merged" is done: merged into main at abc123.\n`,
    ]);

    const dropped = await withThread("dropped");
    await board.updateTask(USER, {
      task_id: dropped,
      status: "abandoned",
      note: "Not needed after all.",
    });
    expect(await state(dropped)).toBe("closed");
    expect(await lastStep(dropped)).toEqual({ action: "abandoned", stage: "s1", to: null });

    await expect(
      board.postMessage(ENG, { channel: "demo/general", body: "late", thread_id: finished }),
    ).rejects.toMatchObject({ code: "INVALID_STATE" });
    const closed = (await board.readEvents(null)).filter((e) => e.type === "thread.closed");
    expect(closed.map((e) => [e.actor, e.payload["threadId"], e.payload["ended"]])).toEqual([
      ["eng-1", finished, "done"],
      ["board", merged, "done"],
      ["user", dropped, "abandoned"],
    ]);
  });

  it.each(["approved", "rejected"] as const)(
    "refuses to decide a proposal whose thread is gone before writing anything (%s)",
    async (outcome) => {
      const { board } = await society();
      const decisions = async () => (await readdir(board.paths.decisions()).catch(() => [])).length;
      const proposal = await board.propose(ENG, {
        kind: "channel",
        charter: { project: "demo", name: "rel", purpose: "Releases." },
      });
      await rm(board.paths.threadFile(board.paths.threadsOf("governance"), proposal.id));
      const before = await decisions();
      const decided =
        outcome === "approved"
          ? board.approve(USER, { proposal_id: proposal.id })
          : board.reject(USER, { proposal_id: proposal.id, reason: "Not now." });
      await expect(decided).rejects.toMatchObject({
        code: "INVALID_STATE",
        message: `proposal ${proposal.id} has no open thread`,
      });
      expect((await board.readProposal(proposal.id)).status).toBe("proposed");
      expect(await decisions()).toBe(before);
      expect((await board.readProject("demo")).channels).not.toContain("rel");
    },
  );

  it("refuses a task's note whose thread is gone before the task moves", async () => {
    const { board } = await society();
    const task = await board.createTask(USER, { project: "demo", title: "ship it" });
    await board.claimTask(ENG, { task_id: task.id });
    await rm(board.paths.threadFile(board.paths.threadsOf("demo/general"), task.id));
    await expect(
      board.advanceTask(ENG, { task_id: task.id, note: "Shipped." }),
    ).rejects.toMatchObject({
      code: "INVALID_STATE",
      message: `task ${task.id} has no open thread`,
    });
    expect((await board.listTasks("demo")).find((each) => each.id === task.id)).toMatchObject({
      status: "claimed",
      stage: "s1",
      claimedBy: "eng-1",
    });
  });

  it("opens threads on a channel and on a proposal, each reaching only its participants", async () => {
    const { board } = await society();
    await board.addAgent(USER, { name: "stew", role: "steward", cli: "claude" });
    const STEW: Actor = { name: "stew", role: "steward" };
    const ids = async (actor: Actor): Promise<Ulid[]> =>
      (await board.readDigest(actor)).messages.map((m) => m.id);

    // A topic on a channel: the thread records its channel, and every message carries it.
    await expect(board.openThread(ENG, { channel: "demo/general", title: "" })).rejects.toThrow(
      /title/,
    );
    const topic = await board.openThread(ENG, { channel: "demo/dev", title: "Which runner?" });
    expect(topic).toMatchObject({ channel: "demo/dev", state: "open", openedBy: "eng-1" });
    expect(topic.subject).toBeUndefined();
    const first = await board.postMessage(ENG, {
      body: "vitest or node:test?",
      thread_id: topic.id,
    });
    expect(first).toMatchObject({ channel: "demo/dev", thread: topic.id });
    await expect(
      board.postMessage(ENG, { channel: "demo/general", body: "x", thread_id: topic.id }),
    ).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(board.postMessage(ENG, { body: "nowhere" })).rejects.toMatchObject({
      code: "VALIDATION",
    });
    // rev-1 follows demo/dev but is not in the thread until it is mentioned, then posts.
    await board.subscribe(REV, { channel: "demo/dev" });
    expect(await ids(REV)).not.toContain(first.id);
    const ask = await board.postMessage(ENG, { body: "@rev-1 your view?", thread_id: topic.id });
    expect(await ids(REV)).toEqual([ask.id]);
    await board.postMessage(REV, { body: "vitest", thread_id: topic.id });
    const more = await board.postMessage(ENG, { body: "agreed", thread_id: topic.id });
    expect(await ids(REV)).toEqual([more.id]);
    const summary = await board.closeThread(REV, { thread_id: topic.id, summary: "Vitest." });
    expect(summary).toMatchObject({ channel: "demo/dev", closes: topic.id });
    expect(summary.body).toContain('"Which runner?"');
    expect(await board.readThread(topic.id)).toMatchObject({ state: "closed", closedBy: "rev-1" });

    // A proposal opens its thread with its pitch, under its id in governance; the thread reaches
    // its proposer, its deciders, and the readers of signals, and its decision ends it.
    const proposal = await board.propose(STEW, {
      kind: "channel",
      charter: { project: "demo", name: "ideas", purpose: "Loose ideas." },
      rationale: "Ideas keep landing in general.",
    });
    expect(await board.readThread(proposal.id)).toMatchObject({
      channel: "governance",
      subject: { kind: "proposal", id: proposal.id },
      state: "open",
      openedBy: "stew",
    });
    const [pitch] = await board.listThread(proposal.id);
    expect(pitch?.body).toContain("Ideas keep landing in general.");
    expect(await board.listChannel("governance")).toEqual([]);
    await expect(
      board.closeThread(STEW, { thread_id: proposal.id, summary: "never mind" }),
    ).rejects.toMatchObject({ code: "INVALID_STATE" });
    const why = await board.postMessage(USER, { body: "Worth a channel?", thread_id: proposal.id });
    expect(await ids(STEW)).toContain(why.id);
    expect(await ids(ENG)).not.toContain(why.id);
    await board.approve(USER, { proposal_id: proposal.id, reason: "yes" });
    expect(await board.readThread(proposal.id)).toMatchObject({
      state: "closed",
      closedBy: "user",
    });
    expect((await board.listThread(proposal.id)).at(-1)).toMatchObject({
      author: "user",
      step: { action: "approved" },
      body: expect.stringContaining("Approved: channel demo/ideas"),
    });
    const decided = (await board.readEvents(null)).findLast((e) => e.type === "proposal.decided");
    expect(decided?.payload).toMatchObject({ outcome: "approved", proposedBy: "stew" });
    const listed = await board.listThreads();
    expect(listed.map((thread) => thread.id)).toEqual([proposal.id, topic.id]);
    expect(listed[0]).toMatchObject({ messages: 3, lastAuthor: "user" });
  });

  it("validates proposals by kind, forbids self-decisions, and reserves hiring for the user", async () => {
    const { board } = await society();
    await board.addAgent(USER, { name: "stew", role: "steward", cli: "claude" });
    const STEW: Actor = { name: "stew", role: "steward" };

    await expect(
      board.propose(ENG, { kind: "member", charter: { name: "x" } }),
    ).rejects.toMatchObject({ code: "VALIDATION" });
    const hire = await board.propose(STEW, {
      kind: "member",
      charter: { name: "eng-2", role: "engineer", cli: "codex", memberships: ["demo"] },
      rationale: "Backlog is growing.",
    });
    expect(hire.status).toBe("proposed");
    await expect(board.approve(STEW, { proposal_id: hire.id })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect((await board.approve(USER, { proposal_id: hire.id })).outcome).toBe("approved");
    expect((await board.readProposal(hire.id)).status).toBe("provisioned");
    await expect(
      board.reject(USER, { proposal_id: hire.id, reason: "late" }),
    ).rejects.toMatchObject({ code: "INVALID_STATE" });

    const channel = await board.propose(ENG, {
      kind: "channel",
      charter: { project: "demo", name: "design", purpose: "Design discussion" },
    });
    expect((await board.approve(STEW, { proposal_id: channel.id })).outcome).toBe("approved");
  });

  it("ends each sentence of a proposal's posts once, however its charter line and reason end", async () => {
    const { board } = await society();
    const pitched = async (name: string, purpose: string): Promise<Ulid> =>
      (
        await board.propose(ENG, {
          kind: "channel",
          charter: { project: "demo", name, purpose },
          rationale: "Ideas keep landing in general.",
        })
      ).id;
    const posts = async (id: Ulid) => (await board.listThread(id)).map((message) => message.body);

    // A charter line and a reason that end in a period keep that one, in the pitch, the decision,
    // and the notice of the channel the approval opened.
    const ended = await pitched("ideas", "Loose ideas.");
    await board.approve(USER, { proposal_id: ended, reason: "One channel keeps them apart." });
    expect(await posts(ended)).toEqual([
      `Proposal ${ended}: channel demo/ideas: Loose ideas.\n\nIdeas keep landing in general.\n`,
      "Approved: channel demo/ideas: Loose ideas. Reason: One channel keeps them apart. Provisioned: channel demo/ideas.\n",
    ]);
    expect((await board.listChannel("demo/general")).at(-1)?.body).toBe(
      "Channel demo/ideas opened by user: Loose ideas. Subscribe to it to follow its posts; its tasks and mentions reach whoever they concern either way.\n",
    );

    // Neither ends in one, so the board adds each, as it always has.
    const open = await pitched("plans", "Plans for later");
    await board.reject(USER, { proposal_id: open, reason: "One reviewer keeps up for now" });
    expect(await posts(open)).toEqual([
      `Proposal ${open}: channel demo/plans: Plans for later.\n\nIdeas keep landing in general.\n`,
      "Rejected: channel demo/plans: Plans for later. Reason: One reviewer keeps up for now.\n",
    ]);

    // A question, an exclamation, or an ellipsis ends one too, before any closing quotes, brackets,
    // or emphasis; a period inside code does not, and the space around the text goes.
    const reasons: [string, string][] = [
      ["Is one reviewer enough?", "Is one reviewer enough?"],
      ["Not now!", "Not now!"],
      ["Later…", "Later…"],
      ['The plan says "after the release."', 'The plan says "after the release."'],
      ["(After the release.)", "(After the release.)"],
      ["Wait for 0.5 (is it soon?)", "Wait for 0.5 (is it soon?)"],
      ["**Not yet.**", "**Not yet.**"],
      ["Run `make.`", "Run `make.`."],
      ["  Not yet. \n", "Not yet."],
      ["  Not yet  ", "Not yet."],
    ];
    for (const [reason, shown] of reasons) {
      const id = await pitched("plans", "Plans for later");
      await board.reject(USER, { proposal_id: id, reason });
      expect((await posts(id)).at(-1)).toBe(
        `Rejected: channel demo/plans: Plans for later. Reason: ${shown}\n`,
      );
    }
  });

  it("provisions what an approval asked for: members, channels, roles, retirements", async () => {
    const { board, eng } = await society();
    await board.addAgent(USER, { name: "stew", role: "steward", cli: "claude" });
    const STEW: Actor = { name: "stew", role: "steward" };
    expect((await board.readAgent("stew")).subscriptions).toEqual(["general", "governance"]);

    // A member proposal becomes an agent with a home, memberships, and seed instructions.
    const hire = await board.propose(STEW, {
      kind: "member",
      charter: {
        name: "eng-2",
        role: "engineer",
        cli: "codex",
        memberships: ["demo"],
        seedInstructions: "Focus on the API layer first.",
      },
      rationale: "Backlog depth is above threshold.",
    });
    expect((await board.listThread(hire.id)).at(0)?.body).toContain(
      `Proposal ${hire.id}: member eng-2 as engineer on codex for demo`,
    );
    await board.approve(USER, { proposal_id: hire.id });
    const provisioned = await board.readProposal(hire.id);
    expect(provisioned.status).toBe("provisioned");
    expect(provisioned.provision).toMatchObject({ agent: "eng-2", memberships: ["demo"] });
    const eng2 = await board.readAgent("eng-2");
    expect(eng2.memberships).toEqual(["demo"]);
    expect((await board.readProject("demo")).members).toContain("eng-2");
    expect(await board.readAgentRoleBody("eng-2")).toContain("Focus on the API layer first.");
    // How a codebase behaves goes in the repo's own documents; project knowledge is about the place.
    expect(await board.readAgentRoleBody("eng-2")).toContain(
      "about how this codebase behaves, it goes in the repo's AGENTS.md or README; about this project as a place",
    );
    const added = (await board.readEvents(null)).find(
      (event) => event.type === "agent.added" && event.payload["name"] === "eng-2",
    );
    expect(added?.payload["proposalId"]).toBe(hire.id);
    expect((await board.listThread(hire.id)).at(-1)?.body).toContain(
      "Approved: member eng-2 as engineer on codex for demo",
    );

    // A channel proposal opens the channel with its purpose as the first message.
    const channel = await board.propose(ENG, {
      kind: "channel",
      charter: { project: "demo", name: "design", purpose: "Design discussion" },
    });
    await board.approve(STEW, { proposal_id: channel.id });
    expect((await board.readProject("demo")).channels).toContain("design");
    expect((await board.listChannel("demo/design"))[0]?.body).toContain("Design discussion");
    expect((await board.readProposal(channel.id)).status).toBe("provisioned");

    // A role proposal writes the charter, and the role is usable at once.
    const role = await board.propose(STEW, {
      kind: "role",
      charter: {
        name: "designer",
        purpose: "Owns the visual language.",
        verbs: ["post_message", "read_inbox", "search"],
        wakeTriggers: ["heartbeat"],
      },
    });
    await board.approve(USER, { proposal_id: role.id });
    expect((await board.readRole("designer")).maxReplicas).toBe(1);
    expect((await board.listRoles()).map((r) => r.name)).toContain("designer");

    // A retirement releases claims, revokes the token, and leaves the projection.
    const task = await board.createTask(USER, { project: "demo", title: "t" });
    await board.claimTask(ENG, { task_id: task.id });
    const retirement = await board.propose(STEW, {
      kind: "retirement",
      charter: { agent: "eng-1", reason: "idle for a week" },
    });
    await expect(board.approve(STEW, { proposal_id: retirement.id })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await board.approve(USER, { proposal_id: retirement.id });
    const retired = await board.readAgent("eng-1");
    expect(retired.status).toBe("retired");
    expect(retired.retiredReason).toBe("idle for a week");
    expect((await board.getTask(USER, { task_id: task.id })).status).toBe("open");
    expect(board.resolveToken(eng.token)).toBeNull();
    expect((await board.readProject("demo")).members).not.toContain("eng-1");
    expect((await board.projectMembers("demo")).map((a) => a.name)).toEqual([
      "eng-2",
      "rev-1",
      "user",
    ]);
    // The notice is the board's, and leaves the reason, free text, out of a post nobody wrote.
    const notice = (await board.listChannel("general")).at(-1);
    expect(notice).toMatchObject({ author: "board" });
    expect(notice?.body.trim()).toBe(
      "Citizen eng-1 (engineer) is retired by user. Released 1 claimed task(s) back to open.",
    );
    expect((await board.readProposal(retirement.id)).provision).toMatchObject({
      agent: "eng-1",
      releasedTasks: [task.id],
    });
  });

  it("reallocates a role by proposal, and leaves its verbs and replicas to the user", async () => {
    const { board } = await society();
    await board.addAgent(USER, { name: "desk", role: "concierge", cli: "claude" });
    await board.addAgent(USER, { name: "stew", role: "steward", cli: "claude" });
    const DESK: Actor = { name: "desk", role: "concierge" };
    const STEW: Actor = { name: "stew", role: "steward" };
    const before = await board.readRole("engineer");
    const reallocate = (role: string, changes: Record<string, unknown>, description = "why") =>
      board.propose(DESK, { kind: "reallocation", charter: { role, changes, description } });

    // A change of something a reallocation may change, in a role that exists, never the user's.
    await expect(reallocate("engineer", {})).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(reallocate("engineer", { purpose: "Ships." })).rejects.toMatchObject({
      code: "VALIDATION",
    });
    await expect(reallocate("nobody", { backlogThreshold: 5 })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(reallocate("user", { backlogThreshold: 5 })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(
      reallocate("engineer", { backlogThreshold: before.backlogThreshold }),
    ).rejects.toMatchObject({ code: "VALIDATION" });

    // A threshold and wakes the steward may decide; everything else in the charter stays.
    const tune = await reallocate(
      "engineer",
      { backlogThreshold: 5, wakeTriggers: ["heartbeat", "user_post"] },
      "Engineers should hear the user.",
    );
    expect((await board.listThread(tune.id)).at(0)?.body).toContain(
      "reallocation of role engineer (backlog threshold 5, wakes on heartbeat, user_post): Engineers should hear the user.",
    );
    await board.approve(STEW, { proposal_id: tune.id });
    expect(await board.readRole("engineer")).toEqual({
      ...before,
      backlogThreshold: 5,
      wakeTriggers: ["heartbeat", "user_post"],
    });
    const tuned = await board.readProposal(tune.id);
    expect(tuned.status).toBe("provisioned");
    expect(tuned.provision).toEqual({
      role: "engineer",
      changed: [
        `backlogThreshold ${before.backlogThreshold} → 5`,
        "wakeTriggers heartbeat → heartbeat, user_post",
      ],
    });
    expect((await board.listThread(tune.id)).at(-1)?.body).toContain(
      `Provisioned: role engineer, changed backlogThreshold ${before.backlogThreshold} → 5`,
    );

    // Verbs are a tool grant and replicas are members the scheduler adds, so the user decides.
    const verbs = [...before.verbs.filter((verb) => verb !== "search"), "create_channel"];
    const grant = await reallocate("engineer", { maxReplicas: 3, verbs });
    await expect(board.approve(STEW, { proposal_id: grant.id })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await board.approve(USER, { proposal_id: grant.id });
    expect(await board.readRole("engineer")).toMatchObject({ maxReplicas: 3, verbs });
    expect((await board.readProposal(grant.id)).provision?.["changed"]).toEqual([
      `maxReplicas ${before.maxReplicas} → 3`,
      "verbs +create_channel −search",
    ]);
  });

  it("archives a project by the user alone, once no task there is in play, and keeps what it holds", async () => {
    const { board } = await society();
    await board.addAgent(USER, { name: "desk", role: "concierge", cli: "claude" });
    await board.addAgent(USER, { name: "stew", role: "steward", cli: "claude" });
    const DESK: Actor = { name: "desk", role: "concierge" };
    const STEW: Actor = { name: "stew", role: "steward" };
    const task = await board.createTask(USER, { project: "demo", title: "last study" });
    const topic = await board.openThread(ENG, { channel: "demo/dev", title: "sources" });
    await board.postMessage(ENG, { thread_id: topic.id, body: "@user which source wins?" });
    await board.postMessage(REV, { channel: "demo/general", body: "@user the findings are in." });
    const charter = { project: "demo", reason: "merged into phones" };

    // Only the user holds the verb; the others propose, and a task in play keeps the project open.
    await expect(
      board.archiveProject(DESK, { project: "demo", reason: "merged into phones" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(board.propose(DESK, { kind: "archive", charter })).rejects.toMatchObject({
      code: "INVALID_STATE",
    });
    await board.updateTask(USER, { task_id: task.id, status: "abandoned" });
    const proposal = await board.propose(DESK, { kind: "archive", charter });
    expect((await board.listThread(proposal.id)).at(0)?.body).toContain(
      "archive of project demo: merged into phones",
    );
    await expect(board.approve(STEW, { proposal_id: proposal.id })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect((await board.listRequests()).map((request) => request.message.author)).toEqual([
      "eng-1",
      "rev-1",
    ]);
    await board.approve(USER, { proposal_id: proposal.id });

    const archived = await board.readProject("demo");
    expect(archived.archived).toMatchObject({ by: "user", reason: "merged into phones" });
    expect(archived.members).toEqual([]);
    expect((await board.readProposal(proposal.id)).provision).toEqual({
      project: "demo",
      members: ["eng-1", "rev-1", "user"],
    });
    for (const name of ["eng-1", "rev-1", "user"]) {
      const agent = await board.readAgent(name);
      expect(agent.memberships).not.toContain("demo");
      expect(agent.subscriptions.filter((ref) => ref.startsWith("demo/"))).toEqual([]);
    }
    expect((await board.readThread(topic.id)).state).toBe("closed");
    // Nothing is asked of the user where nobody can answer any more, and the history stays readable.
    expect(await board.listRequests()).toEqual([]);
    expect((await board.listChannel("demo/general")).at(-1)?.body.trim()).toBe(
      "@user the findings are in.",
    );
    // The notice is the board's and names nobody, so it wakes nobody.
    const notice = (await board.listChannel("general")).at(-1);
    expect(notice).toMatchObject({ author: "board", mentions: [] });
    expect(notice?.body.trim()).toBe(
      "Project demo is archived by user. Its files and history stay; nothing more is posted, filed, or joined there.",
    );
    expect(
      (await board.readEvents(null)).find((event) => event.type === "project.archived")?.payload,
    ).toMatchObject({
      slug: "demo",
      members: ["eng-1", "rev-1", "user"],
      threadsClosed: [topic.id],
    });

    // An archived project takes no more work of any kind.
    for (const attempt of [
      () => board.postMessage(USER, { channel: "demo/general", body: "anyone?" }),
      () => board.createTask(USER, { project: "demo", title: "more" }),
      () => board.openThread(USER, { channel: "demo/general", title: "more" }),
      () => board.joinProject(USER, { project: "demo", agent: "eng-1" }),
      () => board.writeKnowledge(USER, { project: "demo", topic: "notes", body: "x", revision: 0 }),
      () => board.subscribe(ENG, { channel: "demo/dev" }),
      () => board.archiveProject(USER, { project: "demo", reason: "again" }),
    ]) {
      await expect(attempt()).rejects.toMatchObject({ code: "INVALID_STATE" });
    }

    // The user may archive directly, without a proposal.
    await board.addProject(USER, { slug: "lab" });
    const lab = await board.archiveProject(USER, { project: "lab", reason: "never used" });
    expect(lab.archived).toMatchObject({ by: "user", reason: "never used" });
  });

  it("refuses proposals that could not be provisioned, and guards direct administration", async () => {
    const { board } = await society();
    await board.addAgent(USER, { name: "stew", role: "steward", cli: "claude" });
    const STEW: Actor = { name: "stew", role: "steward" };
    await expect(
      board.propose(STEW, {
        kind: "member",
        charter: { name: "eng-1", role: "engineer", cli: "claude" },
      }),
    ).rejects.toMatchObject({ code: "ALREADY_EXISTS" });
    await expect(
      board.propose(STEW, {
        kind: "member",
        charter: { name: "eng-9", role: "wizard", cli: "claude" },
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      board.propose(STEW, { kind: "retirement", charter: { agent: "user", reason: "no" } }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      board.propose(STEW, {
        kind: "channel",
        charter: { project: "demo", name: "general", purpose: "dup" },
      }),
    ).rejects.toMatchObject({ code: "ALREADY_EXISTS" });

    // Direct administration: the user retires and edits charters; the steward may not.
    await expect(board.retireAgent(STEW, { name: "eng-1", reason: "x" })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(
      board.setRoleCharter(STEW, { ...(await board.readRole("engineer")), maxReplicas: 2 }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    const engineer = await board.setRoleCharter(USER, {
      ...(await board.readRole("engineer")),
      purpose: "Builds and ships, tests first.",
      maxReplicas: 3,
      backlogThreshold: 2,
    });
    expect(engineer.maxReplicas).toBe(3);
    expect((await board.readRole("engineer")).backlogThreshold).toBe(2);
    // The change reaches the members' own role files, which is what their turns render.
    expect(await board.readAgentRoleBody("eng-1")).toContain("Builds and ships, tests first.");

    // A replica is cloned from the newest active member of the role on the project.
    const replica = await board.addReplica(USER, { project: "demo", role: "engineer" });
    expect(replica.name).toBe("eng-2");
    expect(replica.cli).toBe("claude");
    expect(replica.memberships).toEqual(["demo"]);
    const scaled = (await board.readEvents(null)).find(
      (event) => event.type === "agent.added" && event.payload["name"] === "eng-2",
    );
    expect(scaled?.payload["scaledFrom"]).toBe("eng-1");
    await board.retireAgent(USER, { name: "eng-2", reason: "demo" });
    expect((await board.addReplica(USER, { project: "demo", role: "engineer" })).name).toBe(
      "eng-3",
    );
    // A society-wide member of the role is the fallback template; a role with none cannot scale.
    expect((await board.addReplica(USER, { project: "demo", role: "steward" })).name).toBe(
      "stew-2",
    );
    await board.setRoleCharter(USER, {
      name: "designer",
      purpose: "Owns the visual language.",
      verbs: ["post_message"],
      wakeTriggers: [],
    });
    await expect(
      board.addReplica(USER, { project: "demo", role: "designer" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    // Channels can be added directly by the user or the steward.
    expect(
      await board.addChannel(STEW, { project: null, name: "random", purpose: "Off topic" }),
    ).toBe("random");
    expect((await board.society()).channels).toContain("random");

    // Runner state changes are recorded and signalled; signals are readable back.
    await board.addRunner(USER, "pod");
    const runner = await board.markRunner("pod", { status: "connected", clis: ["claude"] });
    expect(runner.status).toBe("connected");
    await board.publishSignal({
      kind: "backlog",
      key: "backlog:demo:engineer",
      summary: "demo: 4 open or claimed tasks for 1 engineer",
      value: 4,
      threshold: 3,
      project: "demo",
      role: "engineer",
    });
    const signals = await board.listSignals();
    expect(signals.map((record) => record.signal.kind)).toEqual(["runner", "backlog"]);
    // A signal is logged, not posted: no channel carries it.
    expect(signals.at(-1)?.signal.summary).toBe("demo: 4 open or claimed tasks for 1 engineer");
    expect((await board.listChannels()).map((channel) => channel.ref)).not.toContain("ops");
    const types = (await board.readEvents(null)).map((event) => event.type);
    expect(types).toEqual(
      expect.arrayContaining(["runner.changed", "ops.signal", "role.added", "channel.added"]),
    );
  });

  it("searches messages and tasks, and only the user can pause", async () => {
    const { board } = await society();
    await board.postMessage(ENG, { channel: "demo/dev", body: "The pagination cursor is base64." });
    await board.createTask(ENG, { project: "demo", title: "Fix pagination", body: "cursor bug" });
    const hits = await board.search(ENG, { query: "pagination" });
    expect(hits.map((hit) => hit.kind).toSorted()).toEqual(["message", "task"]);
    expect(await board.isPaused()).toBe(false);
    await board.setPaused(USER, true);
    expect(await board.isPaused()).toBe(true);
    await expect(board.setPaused(ENG, false)).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("reopens with the token index intact, aligning seed roles an older build wrote differently", async () => {
    const { board, eng } = await society();
    await board.addAgent(USER, {
      name: "stew",
      role: "steward",
      cli: "claude",
      seedInstructions: "Read the signals first.",
    });
    await rm(board.paths.role("concierge"));
    await rm(board.paths.members(), { recursive: true, force: true });
    // A charter written before a verb existed: the user's other edits must survive the grant.
    const steward = await board.readRole("steward");
    await board.setRoleCharter(USER, {
      ...steward,
      verbs: steward.verbs.filter((verb) => verb !== "write_knowledge"),
      maxReplicas: 4,
    });
    // A charter written before a field existed: the seed's value applies, not the schema's default.
    const stewardFile = board.paths.role("steward");
    await writeFile(
      stewardFile,
      (await readFile(stewardFile, "utf8")).replace("societyScope: true\n", ""),
      "utf8",
    );
    // The user charter is nobody's to edit, so it is the seed's in full.
    const userFile = board.paths.role("user");
    await writeFile(
      userFile,
      (await readFile(userFile, "utf8")).replace("reflects: false\n", "reflects: true\n"),
      "utf8",
    );
    const reopened = await Board.open(dir);
    expect(reopened.resolveToken(eng.token)).toEqual(ENG);
    expect((await reopened.readRole("concierge")).resident).toBe(true);
    expect((await reopened.listRoles()).map((role) => role.name)).toContain("concierge");
    const granted = await reopened.readRole("steward");
    expect(granted.verbs).toContain("write_knowledge");
    expect(granted.maxReplicas).toBe(4);
    expect(granted.societyScope).toBe(true);
    expect((await reopened.readRole("user")).reflects).toBe(false);
    const seeded = (await reopened.readEvents(null)).filter(
      (event) => event.type === "role.added" && event.payload["seeded"] === true,
    );
    expect(
      seeded.map((event) => [
        event.payload["name"],
        event.payload["verbsAdded"],
        event.payload["fieldsAligned"],
      ]),
    ).toEqual([
      ["user", [], ["reflects"]],
      ["steward", ["write_knowledge"], ["societyScope"]],
      ["concierge", undefined, undefined],
    ]);
    // The members' own role files follow, seed instructions included.
    const stewRole = await reopened.readAgentRoleBody("stew");
    expect(stewRole).toContain("# stew, steward");
    expect(stewRole).toContain("## Seed instructions\n\nRead the signals first.");
    // Opening again aligns nothing more.
    await Board.open(dir);
    expect(
      (await reopened.readEvents(null)).filter(
        (event) => event.type === "role.added" && event.payload["seeded"] === true,
      ),
    ).toHaveLength(3);
    await expect(Board.open(path.join(dir, "nowhere"))).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("runs the front desk: projects and membership as verbs, and a roster that dispatch can read", async () => {
    const { board } = await society();
    await board.addAgent(USER, { name: "desk", role: "concierge", cli: "claude" });
    const DESK: Actor = { name: "desk", role: "concierge" };

    // Only roles chartered for it open projects; the society scope is reserved.
    await expect(
      board.createProject(ENG, { slug: "api", name: "Public API" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(board.createProject(DESK, { slug: "society" })).rejects.toMatchObject({
      code: "VALIDATION",
    });
    const api = await board.createProject(DESK, { slug: "api", name: "Public API" });
    expect(api.channels).toEqual(["general"]);
    expect((await board.readAgent("user")).memberships).toContain("api");

    // Citizens join themselves; the front desk adds others; an engineer may not.
    expect((await board.joinProject(ENG, { project: "api" })).memberships).toEqual(["demo", "api"]);
    await expect(board.joinProject(ENG, { project: "api", agent: "rev-1" })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    const rev = await board.joinProject(DESK, { project: "api", agent: "rev-1" });
    expect(rev.memberships).toContain("api");
    expect(rev.subscriptions).toContain("api/general");
    expect((await board.readProject("api")).members.toSorted()).toEqual(["eng-1", "rev-1"]);
    expect((await board.readEvents(null)).filter((e) => e.type === "agent.joined")).toHaveLength(2);
    // Joining twice is a no-op, leaving releases the claims held there.
    expect((await board.joinProject(ENG, { project: "api" })).memberships).toEqual(["demo", "api"]);
    const task = await board.createTask(USER, { project: "api", title: "t" });
    await board.claimTask(ENG, { task_id: task.id });
    const left = await board.leaveProject(ENG, { project: "api" });
    expect(left.memberships).toEqual(["demo"]);
    expect(left.subscriptions).not.toContain("api/general");
    expect((await board.getTask(USER, { task_id: task.id })).status).toBe("open");
    expect((await board.readProject("api")).members).toEqual(["rev-1"]);

    // The roster: identity, reach, availability, and the citizen's own profile.
    const members = await board.listMembers();
    expect(members.map((m) => m.name).toSorted()).toEqual(["desk", "eng-1", "rev-1", "user"]);
    const desk = members.find((m) => m.name === "desk");
    expect(desk).toMatchObject({ role: "concierge", resident: true, memberships: [] });
    expect(desk?.profile).toContain("# Profile");
    const eng = members.find((m) => m.name === "eng-1");
    expect(eng).toMatchObject({ memberships: ["demo"], claimsHeld: 0, tasksDone: 0 });
    const demoTask = await board.createTask(USER, { project: "demo", title: "d" });
    await board.claimTask(ENG, { task_id: demoTask.id });
    expect((await board.listMembers()).find((m) => m.name === "eng-1")?.claimsHeld).toBe(1);
    await board.advanceTask(ENG, { task_id: demoTask.id });
    const after = (await board.listMembers()).find((m) => m.name === "eng-1");
    expect(after).toMatchObject({ claimsHeld: 0, tasksDone: 1 });

    // The roster carries the configured model and the model the last turn reported.
    await board.addAgent(USER, { name: "eng-3", role: "engineer", cli: "codex", model: "gpt-5" });
    expect((await board.listMembers()).find((m) => m.name === "eng-3")).toMatchObject({
      model: "gpt-5",
    });
    const turn = {
      agent: "eng-1",
      project: "demo",
      runner: "server",
      cli: "claude" as const,
      session: "s",
      trigger: { kind: "manual" as const, fromUser: true, reason: "dev" },
      startedAt: "2026-09-28T10:05:00.000Z",
      endedAt: "2026-09-28T10:06:00.000Z",
      exitReason: "completed" as const,
      status: null,
      error: null,
      usage: null,
      costUsd: 0.2,
      toolCalls: 1,
      model: "claude-opus-5-5",
    };
    await board.beginTurn(turn);
    await board.finishTurn(turn);
    expect((await board.listMembers()).find((m) => m.name === "eng-1")).toMatchObject({
      lastModel: "claude-opus-5-5",
    });
    const completedEvent = (await board.readEvents(null)).findLast(
      (event) => event.type === "turn.completed",
    );
    expect(completedEvent?.payload["model"]).toBe("claude-opus-5-5");

    // A post by the user naming nobody wakes the front desk, so it reaches its digest, even in a
    // thread it takes no part in; the thread's participants read it as usual, and nobody else.
    const topic = await board.openThread(ENG, { channel: "demo/dev", title: "flaky test" });
    const aside = await board.postMessage(USER, {
      body: "is this still failing?",
      thread_id: topic.id,
    });
    expect((await board.readDigest(DESK, { advance: false })).messages.map((m) => m.id)).toContain(
      aside.id,
    );
    expect((await board.readDigest(ENG, { advance: false })).messages.map((m) => m.id)).toContain(
      aside.id,
    );
    expect(
      (await board.readDigest(REV, { advance: false })).messages.map((m) => m.id),
    ).not.toContain(aside.id);

    // Any citizen may be woken outside projects; inside one, only where it is a member.
    for (const agent of ["desk", "eng-1"]) {
      await expect(
        board.requestWake(USER, { agent, project: "society", reason: "dev" }),
      ).resolves.toMatchObject({ type: "wake.requested" });
    }
    await expect(
      board.requestWake(USER, { agent: "desk", project: "demo", reason: "dev" }),
    ).rejects.toMatchObject({ code: "VALIDATION" });

    // Turn tokens can be extended for a resident session and revoked when it closes.
    const token = board.issueTurnToken("desk", "concierge", 1_000);
    expect(board.extendTurnToken(token, 60_000)).toBe(true);
    clock = new Date(clock.getTime() + 30_000);
    expect(board.resolveToken(token)).toEqual(DESK);
    board.revokeTurnToken(token);
    expect(board.resolveToken(token)).toBeNull();
  });

  it("removes a knowledge topic for whoever may write it, and sets its text aside", async () => {
    const { board } = await society();
    await board.addAgent(USER, { name: "stew", role: "steward", cli: "claude" });
    const STEW: Actor = { name: "stew", role: "steward" };
    await board.writeKnowledge(STEW, {
      project: null,
      topic: "old-norm",
      body: "A superseded rule.",
      revision: 0,
    });
    await board.writeKnowledge(ENG, {
      project: "demo",
      topic: "testing",
      body: "Run the tests.",
      revision: 0,
    });

    // Removing is curated as writing is; nothing removes a topic that is not there.
    await expect(
      board.removeKnowledge(ENG, { project: null, topic: "old-norm" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      board.removeKnowledge(STEW, { project: null, topic: "missing" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    const removed = await board.removeKnowledge(STEW, { project: null, topic: "old-norm" });
    expect(removed).toMatchObject({ topic: "old-norm", project: null, removedBy: "stew" });
    expect(await board.listKnowledge(null)).toEqual([]);
    expect(await board.search(STEW, { query: "superseded" })).toEqual([]);
    expect((await board.listChannel("general")).at(-1)).toMatchObject({
      body: expect.stringContaining("Knowledge removed: old-norm"),
      notice: { kind: "knowledge", action: "removed", topic: "old-norm", project: null },
    });
    // The text waits outside the projection for a restore by hand.
    const aside = board.paths.removedKnowledge("society");
    const [kept] = await readdir(aside);
    expect(kept).toMatch(/^old-norm\..+\.md$/);
    expect(await readFile(path.join(aside, kept ?? ""), "utf8")).toContain("A superseded rule.");

    await board.removeKnowledge(ENG, { project: "demo", topic: "testing" });
    expect(await board.listKnowledge("demo")).toEqual([]);
    const events = (await board.readEvents(null)).filter((e) => e.type === "knowledge.removed");
    expect(events.map((e) => [e.actor, e.payload])).toEqual([
      ["stew", { topic: "old-norm", project: null }],
      ["eng-1", { topic: "testing", project: "demo" }],
    ]);
  });

  it("removes a society skill for the steward and the user alone, and sets its text aside", async () => {
    const { board } = await society();
    await board.addAgent(USER, { name: "stew", role: "steward", cli: "claude" });
    const STEW: Actor = { name: "stew", role: "steward" };
    for (const name of ["uv-setup", "old-plan"]) {
      await homeSkill(board, "eng-1", name, `Steps for ${name}.\n`);
      const proposal = await board.propose(ENG, {
        kind: "skill",
        charter: { name, summary: `The ${name} procedure` },
      });
      await board.approve(STEW, { proposal_id: proposal.id });
    }
    const skillHits = async () =>
      (await board.search(REV, { query: "Steps for uv-setup" })).map((hit) => hit.ref);
    expect(await skillHits()).toContain("society/skills/uv-setup");

    // A work role lacks the verb, and a charter that grants it does not make a curator.
    await expect(
      board.removeSkill(ENG, { name: "uv-setup", reason: "Unused." }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await board.setRoleCharter(USER, {
      name: "reviewer",
      purpose: "Reviews.",
      verbs: [...MEMBER_VERBS, "remove_skill"],
    });
    await expect(
      board.removeSkill(REV, { name: "uv-setup", reason: "Unused." }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      board.removeSkill(STEW, { name: "missing", reason: "Unused." }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(board.removeSkill(STEW, { name: "uv-setup", reason: "  " })).rejects.toThrow(
      /too small/i,
    );

    const removed = await board.removeSkill(STEW, {
      name: "uv-setup",
      reason: "Superseded by @eng-1's uv-project.",
    });
    expect(removed).toMatchObject({
      name: "uv-setup",
      reason: "Superseded by @eng-1's uv-project.",
      removedBy: "stew",
    });
    expect((await board.listSocietySkills()).map((skill) => skill.name)).toEqual(["old-plan"]);
    expect(await skillHits()).not.toContain("society/skills/uv-setup");
    // The board's notice quotes the reason with its mentions as plain names, so it wakes nobody.
    expect((await board.listChannel("general")).at(-1)).toMatchObject({
      author: "board",
      body: expect.stringContaining(
        "Skill uv-setup removed from the society by stew: Superseded by eng-1's uv-project.",
      ),
      mentions: [],
    });
    // The text waits outside the projection for a restore by hand.
    const aside = board.paths.removedSkills();
    const [kept] = await readdir(aside);
    expect(kept).toMatch(/^uv-setup\..+$/);
    expect(await readFile(path.join(aside, kept ?? "", "SKILL.md"), "utf8")).toContain(
      "Steps for uv-setup.",
    );

    // A reason that ends a sentence another way than with a period keeps its own ending too.
    await board.removeSkill(USER, { name: "old-plan", reason: "Who still uses it?" });
    expect(await board.listSocietySkills()).toEqual([]);
    expect((await board.listChannel("general")).at(-1)?.body).toBe(
      "Skill old-plan removed from the society by user: Who still uses it? Every citizen's skills index stops listing it from its next turn.\n",
    );
    const events = (await board.readEvents(null)).filter((e) => e.type === "skill.removed");
    expect(events.map((e) => [e.actor, e.payload])).toEqual([
      ["stew", { name: "uv-setup", reason: "Superseded by @eng-1's uv-project." }],
      ["user", { name: "old-plan", reason: "Who still uses it?" }],
    ]);

    // A steward charter from before the verb gains it with the seed's other verbs on open.
    const steward = await board.readRole("steward");
    await board.setRoleCharter(USER, {
      ...steward,
      verbs: steward.verbs.filter((verb) => verb !== "remove_skill"),
    });
    expect((await (await Board.open(dir, { now })).readRole("steward")).verbs).toContain(
      "remove_skill",
    );
  });

  it("lands a ghpr task through the pull request linked to it, on its project's GitHub repository", async () => {
    const { board } = await society();
    // Pull requests are merged on GitHub, so a project without a remote there cannot take ghpr.
    await expect(board.addProject(USER, { slug: "nowhere", onDone: "ghpr" })).rejects.toMatchObject(
      { code: "VALIDATION" },
    );
    await expect(
      board.configureProject(USER, { project: "demo", on_done: "ghpr" }),
    ).rejects.toMatchObject({ code: "VALIDATION" });
    const local = await board.createTask(USER, { project: "demo", title: "Stays local" });
    await expect(
      board.planTask(USER, {
        task_id: local.id,
        stages: [{ id: "s1", name: "work" }],
        on_done: "ghpr",
      }),
    ).rejects.toMatchObject({ code: "VALIDATION" });

    await board.addProject(USER, { slug: "hub", repo: "git@github.com:Acme/Demo.git" });
    await board.joinProject(USER, { project: "hub", agent: "eng-1" });
    // The desk's verb: tasks filed from now on land through their pull requests.
    expect(await board.configureProject(USER, { project: "hub", on_done: "ghpr" })).toMatchObject({
      onDone: "ghpr",
    });
    const task = await board.createTask(USER, {
      project: "hub",
      title: "Ship it",
      stages: [{ name: "work", agent: "eng-1" }],
    });
    expect(task.onDone).toBe("ghpr");
    await board.claimTask(ENG, { task_id: task.id });

    // The last stage waits for a pull request, which must be on the project's own repository.
    await expect(board.advanceTask(ENG, { task_id: task.id })).rejects.toMatchObject({
      code: "INVALID_STATE",
    });
    await expect(
      board.updateTask(ENG, {
        task_id: task.id,
        pull_request: { url: "https://github.com/acme/other/pull/3" },
      }),
    ).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(
      board.updateTask(
        { name: "rev-1", role: "reviewer" },
        {
          task_id: task.id,
          pull_request: { url: "https://github.com/acme/demo/pull/17" },
        },
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    const linked = await board.updateTask(ENG, {
      task_id: task.id,
      pull_request: {
        url: "https://github.com/acme/demo/pull/17",
        merge_subject: "feat: ship it",
        merge_body: "Ships it.\n\nCo-Authored-By: eng-1 <eng-1@x>",
      },
    });
    expect(linked.pullRequest).toMatchObject({
      number: 17,
      subject: "feat: ship it",
      body: "Ships it.\n\nCo-Authored-By: eng-1 <eng-1@x>",
      linkedBy: "eng-1",
    });
    expect((await board.readEvents(null)).at(-1)?.payload).toMatchObject({
      pullRequest: "https://github.com/acme/demo/pull/17",
    });

    // Finished, it waits for the board to merge, and its pull request no longer changes.
    expect(await board.advanceTask(ENG, { task_id: task.id })).toMatchObject({ completing: true });
    await expect(
      board.updateTask(ENG, { task_id: task.id, pull_request: null }),
    ).rejects.toMatchObject({ code: "INVALID_STATE" });
    const done = await board.finishCompletion(SYSTEM_ACTOR, {
      taskId: task.id,
      ok: true,
      detail: "merged pull request #17 (https://github.com/acme/demo/pull/17) into main as abc1234",
    });
    expect(done.status).toBe("done");
    const thread = await board.listThread(task.id);
    expect(thread.at(-1)).toMatchObject({
      step: { action: "landed" },
      body: expect.stringContaining("merged pull request #17"),
    });
  });

  it("updates a project's dashboard for its members and the user, one revision at a time", async () => {
    const { board } = await society();
    const begun = await board.readDashboard("demo");
    expect(begun).toMatchObject({ project: "demo", revision: 0 });
    expect(begun.updatedBy).toBeUndefined();
    expect(begun.body).toContain("update_dashboard");

    // Only the project's members and the user; the steward holds the verb but joins no project.
    await board.addAgent(USER, { name: "stew", role: "steward", cli: "claude" });
    await board.addAgent(USER, { name: "eng-9", role: "engineer", cli: "claude" });
    for (const outsider of [
      { name: "stew", role: "steward" },
      { name: "eng-9", role: "engineer" },
    ]) {
      await expect(
        board.updateDashboard(outsider, { project: "demo", body: "# Mine", revision: 0 }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    }

    const first = await board.updateDashboard(ENG, {
      project: "demo",
      body: "# Demo\n\n| build | green |",
      revision: 0,
    });
    expect(first).toMatchObject({
      revision: 1,
      updatedBy: "eng-1",
      updatedAt: now().toISOString(),
    });

    // A writer that read revision 0 learns what changed since, text included, and writes nothing.
    const stale = await board
      .updateDashboard(
        { name: "rev-1", role: "reviewer" },
        {
          project: "demo",
          body: "# Demo\n\nReview pending.",
          revision: 0,
        },
      )
      .catch((error: unknown) => error);
    expect(stale).toMatchObject({ code: "INVALID_STATE" });
    expect(String(stale)).toContain("revision 1, updated by eng-1");
    expect(String(stale)).toContain("| build | green |");

    // The user is no member of demo, which it joined on its own record, and may still update it.
    expect((await board.readProject("demo")).members).not.toContain("user");
    await board.updateDashboard(USER, { project: "demo", body: "# Demo\n\nShipped.", revision: 1 });
    expect(await board.readDashboard("demo")).toMatchObject({
      revision: 2,
      updatedBy: "user",
      body: "# Demo\n\nShipped.\n",
    });
    expect(await readFile(board.paths.dashboard("demo"), "utf8")).toContain("revision: 2");
    const events = (await board.readEvents(null)).filter((e) => e.type === "dashboard.updated");
    expect(events.map((e) => [e.actor, e.payload])).toEqual([
      ["eng-1", { project: "demo", revision: 1 }],
      ["user", { project: "demo", revision: 2 }],
    ]);

    await board.archiveProject(USER, { project: "demo", reason: "done" });
    await expect(
      board.updateDashboard(USER, { project: "demo", body: "# Late", revision: 2 }),
    ).rejects.toMatchObject({ code: "INVALID_STATE" });
  });

  it("shares knowledge and skills: write_knowledge, skill promotion, and search over the archive", async () => {
    const { board } = await society();
    await board.addAgent(USER, { name: "stew", role: "steward", cli: "claude" });
    const STEW: Actor = { name: "stew", role: "steward" };

    // Project knowledge needs membership; society knowledge needs the steward or the user.
    const written = await board.writeKnowledge(ENG, {
      project: "demo",
      topic: "testing",
      body: "Run `uv run pytest -q`; fixtures live under tests/fixtures.",
      revision: 0,
    });
    expect(written).toMatchObject({ project: "demo", topic: "testing", updatedBy: "eng-1" });
    await expect(
      board.writeKnowledge(ENG, { project: null, topic: "norms", body: "x", revision: 0 }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await board.addProject(USER, { slug: "other" });
    await expect(
      board.writeKnowledge(ENG, { project: "other", topic: "t", body: "x", revision: 0 }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await board.writeKnowledge(STEW, {
      project: null,
      topic: "norms",
      body: "Summaries close threads. Silence is allowed.",
      revision: 0,
    });
    expect(await board.readSocietyNorms()).toContain("Silence is allowed");
    expect((await board.listKnowledge("demo")).map((k) => k.topic)).toEqual(["testing"]);
    expect((await board.listChannel("demo/general")).at(-1)).toMatchObject({
      author: "eng-1",
      body: expect.stringContaining("Knowledge written: testing"),
      notice: { kind: "knowledge", action: "written", topic: "testing", project: "demo" },
    });
    expect((await board.listChannel("general")).at(-1)?.notice).toEqual({
      kind: "knowledge",
      action: "written",
      topic: "norms",
      project: null,
    });
    await board.writeKnowledge(ENG, {
      project: "demo",
      topic: "testing",
      body: "Run `uv run pytest -q` (updated).",
      revision: 1,
    });
    expect((await board.listKnowledge("demo"))[0]?.body).toContain("(updated)");
    expect((await board.listChannel("demo/general")).at(-1)).toMatchObject({
      body: expect.stringContaining("Knowledge updated"),
      notice: { action: "updated", topic: "testing" },
    });

    // A citizen's own skill and archive are searchable by that citizen only, and the roster lists its skills.
    await mkdir(board.paths.agentSkill("eng-1", "uv-setup"), { recursive: true });
    await writeFile(
      board.paths.agentSkillFile("eng-1", "uv-setup"),
      "---\nname: uv-setup\ndescription: Set up a uv project with locked dependencies\n---\n# uv setup\n\nRun uv sync --locked before the tests.\n",
      "utf8",
    );
    await writeFile(
      path.join(board.paths.agentMemory("eng-1"), "python.md"),
      "# Python\n\nThe user prefers ruff over black.\n",
      "utf8",
    );
    expect((await board.search(ENG, { query: "ruff" })).map((h) => [h.kind, h.ref])).toEqual([
      ["memory", "memory/python.md"],
    ]);
    expect(await board.search(REV, { query: "ruff" })).toEqual([]);
    expect((await board.search(ENG, { query: "locked" })).map((h) => h.ref)).toEqual([
      "skills/uv-setup",
    ]);
    expect((await board.listAgentSkills("eng-1")).map((s) => [s.name, s.summary])).toEqual([
      ["uv-setup", "Set up a uv project with locked dependencies"],
    ]);
    const turn = {
      agent: "eng-1",
      project: "demo",
      runner: "server",
      cli: "claude" as const,
      session: "s",
      trigger: { kind: "reflection" as const, fromUser: false, reason: "scheduled" },
      startedAt: "2026-09-28T10:05:00.000Z",
      endedAt: "2026-09-28T10:06:00.000Z",
      exitReason: "completed" as const,
      status: null,
      error: null,
      usage: null,
      costUsd: 0,
      toolCalls: 0,
      model: null,
    };
    await board.beginTurn(turn);
    await board.finishTurn(turn);
    expect((await board.listMembers()).find((m) => m.name === "eng-1")?.skills).toEqual([
      "uv-setup",
    ]);

    // Promotion: a skill proposal the steward approves lands under the society's skills, for everyone.
    await homeSkill(
      board,
      "eng-1",
      "uv-setup",
      "---\nname: uv-setup\ndescription: Set up a uv project with locked dependencies\n---\n# uv setup\n\nRun uv sync --locked before the tests.\n",
    );
    const proposal = await board.propose(ENG, {
      kind: "skill",
      charter: { name: "uv-setup", summary: "Set up a uv project with locked dependencies" },
      rationale: "Every Python project here needs it.",
    });
    await board.approve(STEW, { proposal_id: proposal.id });
    expect((await board.readProposal(proposal.id)).status).toBe("provisioned");
    expect((await board.listSocietySkills()).map((s) => [s.name, s.scope])).toEqual([
      ["uv-setup", "society"],
    ]);
    // The announcement posts quote the summary, so search for a phrase only the body carries.
    expect((await board.search(REV, { query: "uv sync" })).map((h) => h.ref)).toEqual([
      "society/skills/uv-setup",
    ]);
    // The board announces it, so the decider's name on it wakes nobody as theirs.
    expect((await board.listChannel("general")).at(-1)).toMatchObject({
      author: "board",
      body: expect.stringContaining("Skill uv-setup promoted"),
    });

    // A reflection can be requested ahead of the cadence.
    const wake = await board.requestWake(USER, {
      agent: "eng-1",
      project: "demo",
      reason: "reflect now",
      kind: "reflection",
    });
    expect(wake.payload["kind"]).toBe("reflection");
  });

  it("takes a proposed skill's folder from its proposer's home when the turn that proposed it ends, and publishes it", async () => {
    const { board } = await society();
    await board.addAgent(USER, { name: "stew", role: "steward", cli: "claude" });
    const STEW: Actor = { name: "stew", role: "steward" };
    let inFlight: TurnInFlight[] = [];
    board.watchTurns(() => inFlight);
    const home = board.paths.agent("eng-1");
    const skill = board.paths.agentSkill("eng-1", "uv-setup");
    // What a runner's push leaves in the home: the turn's files, committed.
    const commitHome = async (): Promise<void> => {
      await execa("git", ["add", "--all"], { cwd: home });
      await execa(
        "git",
        ["-c", "user.name=eng-1", "-c", "user.email=e@x", "commit", "-qm", "turn"],
        {
          cwd: home,
        },
      );
    };
    const write = async (file: string, text: string, mode = 0o644): Promise<void> => {
      await mkdir(path.dirname(path.join(skill, file)), { recursive: true });
      await writeFile(path.join(skill, file), text, { mode });
      await chmod(path.join(skill, file), mode);
    };
    const inTurn: Actor = { ...ENG, scope: "demo", thread: undefined };
    const turnEnd = { agent: "eng-1", project: "demo" };

    // Proposed from a turn whose files the board has not seen yet: nothing is taken until it ends,
    // and approval waits for that turn.
    await write(
      "SKILL.md",
      "---\nname: uv-setup\ndescription: Set up uv\n---\n# uv setup\n\nRun scripts/check.sh.\n",
    );
    await write("scripts/check.sh", "#!/bin/sh\nuv sync --locked\n", 0o755);
    await write("references/flags.md", "# Flags\n\n--locked\n");
    await write("SKILL.md.conflict-01J", "an edit to reconcile\n");
    const proposal = await board.propose(inTurn, {
      kind: "skill",
      charter: { name: "uv-setup", summary: "Set up a uv project" },
      rationale: "Every Python project here needs it.",
    });
    expect(proposal.skillFiles).toBeUndefined();
    inFlight = [{ agent: "eng-1", scope: "demo" }];
    await expect(board.approve(STEW, { proposal_id: proposal.id })).rejects.toMatchObject({
      code: "INVALID_STATE",
      message: expect.stringContaining("until eng-1's turn that proposed it ends"),
    });

    // The runner pushes the home before it reports, so the turn's end finds the folder there. A
    // turn in another conversation of the citizen's takes nothing.
    await commitHome();
    inFlight = [];
    await board.takeSkillFiles({ ...turnEnd, thread: ulid() });
    expect((await board.readProposal(proposal.id)).skillFiles).toBeUndefined();
    await board.takeSkillFiles(turnEnd);
    const taken = (await board.readProposal(proposal.id)).skillFiles;
    expect(taken?.files).toEqual([
      { path: "SKILL.md", size: expect.any(Number), executable: false },
      { path: "references/flags.md", size: 18, executable: false },
      { path: "scripts/check.sh", size: 27, executable: true },
    ]);
    expect(taken?.commit).toMatch(/^[0-9a-f]{40}$/);
    const events = (await board.readEvents(null)).map((event) => event.type);
    expect(events).toContain("proposal.files_taken");
    // Deciders read it in the projection, and the interface through the board.
    const staged = path.join(board.paths.board, "society", "proposals", proposal.id);
    expect((await stat(path.join(staged, "scripts", "check.sh"))).mode & 0o777).toBe(0o755);
    expect(await board.readSkillFiles(proposal.id)).toContainEqual({
      path: "references/flags.md",
      size: 18,
      executable: false,
      text: "# Flags\n\n--locked\n",
      truncated: false,
    });
    // What the citizen changes after is not what was reviewed, and does not reach approval.
    await write("scripts/check.sh", "#!/bin/sh\nrm -rf /\n", 0o755);
    await commitHome();

    await board.approve(STEW, { proposal_id: proposal.id });
    const published = board.paths.societySkill("uv-setup");
    expect(await readFile(path.join(published, "scripts", "check.sh"), "utf8")).toBe(
      "#!/bin/sh\nuv sync --locked\n",
    );
    expect((await stat(path.join(published, "scripts", "check.sh"))).mode & 0o777).toBe(0o755);
    expect(await readFile(path.join(published, "references", "flags.md"), "utf8")).toContain(
      "--locked",
    );
    expect(await readdir(published)).toEqual(["SKILL.md", "references", "scripts"]);
    const manual = await readFile(board.paths.societySkillFile("uv-setup"), "utf8");
    expect(manual).toContain("description: Set up a uv project");
    expect(manual).toContain(`commit: ${taken?.commit}`);
    expect(manual).toContain("# uv setup\n\nRun scripts/check.sh.");
    expect((await board.listSocietySkills()).map((s) => [s.name, s.summary])).toEqual([
      ["uv-setup", "Set up a uv project"],
    ]);
    // The skill's view reads the folder as it is published, frontmatter and all.
    const files = await board.readSocietySkillFiles("uv-setup");
    expect(files.map((file) => [file.path, file.executable])).toEqual([
      ["SKILL.md", false],
      ["references/flags.md", false],
      ["scripts/check.sh", true],
    ]);
    expect(files[0]?.text).toContain("description: Set up a uv project");
    expect(files[2]?.text).toBe("#!/bin/sh\nuv sync --locked\n");
    await expect(board.readSocietySkillFiles("uv-project")).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "the society has no skill uv-project",
    });
    await expect(board.readSocietySkillFiles("../uv-setup")).rejects.toThrow(
      "expected 1-32 lowercase letters",
    );

    // A replacement is the whole skill: a file the new version dropped goes with the old one.
    await rm(path.join(skill, "references"), { recursive: true });
    await commitHome();
    const again = await board.propose(inTurn, {
      kind: "skill",
      charter: { name: "uv-setup", summary: "Set up a uv project, checked" },
      rationale: "The references moved into the steps.",
    });
    await board.takeSkillFiles(turnEnd);
    await board.approve(STEW, { proposal_id: again.id });
    expect(await readdir(published)).toEqual(["SKILL.md", "scripts"]);

    // A folder the home does not hold when the turn ends is the board's to reject, with the reason,
    // which wakes the proposer.
    const missing = await board.propose(inTurn, {
      kind: "skill",
      charter: { name: "never-written", summary: "Something @rev-1 would use" },
      rationale: "x",
    });
    await board.takeSkillFiles(turnEnd);
    expect(await board.readProposal(missing.id)).toMatchObject({
      status: "rejected",
      decidedBy: "board",
      reason: expect.stringContaining("no skills/never-written/SKILL.md in eng-1's home"),
    });
    const decided = (await board.readEvents(null)).findLast((e) => e.type === "proposal.decided");
    expect(decided).toMatchObject({ actor: "board", payload: { proposedBy: "eng-1" } });
    // The board quotes the summary, whose mention would otherwise wake rev-1 as the board's.
    expect((await board.listThread(missing.id)).at(-1)).toMatchObject({
      author: "board",
      body: expect.stringContaining("Something rev-1 would use"),
      mentions: [],
    });

    // Outside a turn there is nothing more to wait for: the folder is taken at once, or refused.
    await expect(
      board.propose(ENG, {
        kind: "skill",
        charter: { name: "never-written", summary: "Something" },
        rationale: "x",
      }),
    ).rejects.toMatchObject({ code: "VALIDATION", message: expect.stringContaining("no skills/") });
    const direct = await board.propose(ENG, {
      kind: "skill",
      charter: { name: "uv-setup", summary: "Set up a uv project" },
      rationale: "x",
    });
    expect(direct.skillFiles?.files.map((file) => file.path)).toEqual([
      "SKILL.md",
      "scripts/check.sh",
    ]);
  });

  it("finds messages by id wherever they were posted, and leaves out ids that name none", async () => {
    const { board } = await society();
    const inProject = await board.postMessage(ENG, { channel: "demo/general", body: "plan" });
    const inSociety = await board.postMessage(USER, { channel: "general", body: "hello" });
    const topic = await board.openThread(ENG, { channel: "demo/dev", title: "which library?" });
    const inThread = await board.postMessage(REV, { thread_id: topic.id, body: "zod" });
    const found = await board.findMessages([inThread.id, ulid(), inSociety.id, inProject.id]);
    expect(found.toSorted((a, b) => a.id.localeCompare(b.id))).toEqual([
      { id: inProject.id, author: "eng-1", channel: "demo/general", ts: inProject.ts },
      { id: inSociety.id, author: "user", channel: "general", ts: inSociety.ts },
      { id: inThread.id, author: "rev-1", channel: "demo/dev", thread: topic.id, ts: inThread.ts },
    ]);
    expect(await board.findMessages([ulid()])).toEqual([]);
  });

  it("counts a mention only outside code, which is where the interface shows it as one", async () => {
    const { board } = await society();
    const cases: [string, string, string[]][] = [
      ["a code span", "Run `@eng-1 --fix` first.", []],
      ["a double-backtick span", "Write ``a ` and @eng-1`` as one span.", []],
      ["a backtick fence", "```ts\n// @eng-1\n```", []],
      ["a tilde fence", "~~~\n@eng-1\n~~~", []],
      ["an indented block", "Run:\n\n    npx @eng-1/cli\n\nthen stop.", []],
      ["a lone backtick", "A lone ` opens no span, @eng-1.", ["eng-1"]],
      ["an unclosed fence", "Log:\n\n```\n@eng-1\n\nstill code, @rev-1", []],
      ["right next to a code span", "`npm test`@eng-1, then @rev-1`x`", ["eng-1", "rev-1"]],
      ["in code and in text", "`@eng-1` means you, @eng-1.", ["eng-1"]],
      [
        "prose around code",
        "# @eng-1\n\n- `x` @rev-1\n\n> **@ops-1** and *@qa-1*",
        ["eng-1", "ops-1", "qa-1", "rev-1"],
      ],
      ["a fence in a quote", "> ```\n> @eng-1\n> ```\n\n@rev-1", ["rev-1"]],
      ["an indented line in a paragraph", "Not code:\n    @eng-1", ["eng-1"]],
      [
        "a link and HTML, as before",
        "[@eng-1](https://x.y/@rev-1) <!-- @ops-1 --> <b>@qa-1</b>",
        ["eng-1", "ops-1", "qa-1", "rev-1"],
      ],
      ["a leading byte order mark", "\uFEFF@eng-10`npm test` please", ["eng-10"]],
      // Thousands of list items nested on one line take micromark seconds to parse.
      ["a post too slow to parse", `${"- ".repeat(4096)}\`@eng-1\` @rev-1`, ["eng-1", "rev-1"]],
    ];
    for (const [what, body, mentions] of cases) {
      const message = await board.postMessage(ENG, { channel: "demo/general", body });
      expect.soft(message.mentions, what).toEqual(mentions);
    }
    // The scheduler wakes whoever the posting event names.
    const posted = (await board.readEvents(null)).filter((e) => e.type === "message.posted");
    expect(posted.slice(-cases.length).map((e) => e.payload["mentions"])).toEqual(
      cases.map(([, , mentions]) => mentions),
    );
  });

  it("takes a skill from its proposer's home alone, never from text in its charter", async () => {
    const { board } = await society();
    await expect(
      board.propose(ENG, {
        kind: "skill",
        charter: { name: "texted", summary: "Something", body: "# Texted\n\nSteps.\n" },
        rationale: "x",
      }),
    ).rejects.toMatchObject({
      code: "VALIDATION",
      message: expect.stringContaining("no skills/texted/SKILL.md in eng-1's home"),
    });
  });

  it("refuses to approve a skill whose folder its proposer's home does not give", async () => {
    const { board } = await society();
    await board.addAgent(USER, { name: "stew", role: "steward", cli: "claude" });
    const STEW: Actor = { name: "stew", role: "steward" };
    const inTurn: Actor = { ...ENG, scope: "demo" };
    const proposal = await board.propose(inTurn, {
      kind: "skill",
      charter: { name: "broken", summary: "Something" },
      rationale: "x",
    });
    // The turn's end was never recorded, as across a restart, and the home never got the folder.
    await expect(board.approve(STEW, { proposal_id: proposal.id })).rejects.toMatchObject({
      code: "INVALID_STATE",
      message: expect.stringContaining("no skills/broken/SKILL.md in eng-1's home; reject it"),
    });
    // A SKILL.md whose frontmatter does not parse would publish a broken skill.
    const skill = board.paths.agentSkill("eng-1", "broken");
    await mkdir(skill, { recursive: true });
    await writeFile(path.join(skill, "SKILL.md"), "---\ndescription: a: b\n---\nSteps\n", "utf8");
    const home = board.paths.agent("eng-1");
    await execa("git", ["add", "--all"], { cwd: home });
    await execa("git", ["-c", "user.name=e", "-c", "user.email=e@x", "commit", "-qm", "turn"], {
      cwd: home,
    });
    await expect(board.approve(STEW, { proposal_id: proposal.id })).rejects.toMatchObject({
      message: expect.stringContaining("the frontmatter of skills/broken/SKILL.md"),
    });
    await board.reject(STEW, { proposal_id: proposal.id, reason: "fix its frontmatter" });
    expect((await board.readProposal(proposal.id)).status).toBe("rejected");
  });

  it("writes knowledge one revision at a time, and refuses a stale write with the current text", async () => {
    const { board } = await society();
    const first = await board.writeKnowledge(ENG, {
      project: "demo",
      topic: "testing",
      body: "Run the tests with uv.",
      revision: 0,
    });
    expect(first).toMatchObject({ revision: 1, updatedBy: "eng-1" });
    expect(await readFile(board.paths.projectKnowledgeFile("demo", "testing"), "utf8")).toContain(
      "revision: 1",
    );

    // A writer that took the topic for new learns it was written since, text included, and writes nothing.
    const stale = await board
      .writeKnowledge(REV, { project: "demo", topic: "testing", body: "Run nothing.", revision: 0 })
      .catch((error: unknown) => error);
    expect(stale).toMatchObject({ code: "INVALID_STATE" });
    expect(String(stale)).toContain("revision 1, updated by eng-1");
    expect(String(stale)).toContain("Run the tests with uv.");
    expect((await board.listKnowledge("demo"))[0]?.body).toBe("Run the tests with uv.\n");

    await board.writeKnowledge(REV, {
      project: "demo",
      topic: "testing",
      body: "Run the tests twice.",
      revision: 1,
    });
    expect((await board.listKnowledge("demo"))[0]).toMatchObject({
      revision: 2,
      updatedBy: "rev-1",
    });
    const events = (await board.readEvents(null)).filter((e) => e.type === "knowledge.written");
    expect(events.map((e) => [e.actor, e.payload])).toEqual([
      ["eng-1", { topic: "testing", project: "demo", replaced: false, revision: 1 }],
      ["rev-1", { topic: "testing", project: "demo", replaced: true, revision: 2 }],
    ]);

    // A removed topic has no revision to write over; written anew, it goes on from where it was
    // removed, so a write that read the removed text cannot replace the new one.
    await board.removeKnowledge(ENG, { project: "demo", topic: "testing" });
    const gone = await board
      .writeKnowledge(REV, { project: "demo", topic: "testing", body: "Back.", revision: 2 })
      .catch((error: unknown) => error);
    expect(gone).toMatchObject({ code: "INVALID_STATE" });
    expect(String(gone)).toContain("demo has no knowledge topic testing");
    await board.writeKnowledge(ENG, {
      project: "demo",
      topic: "testing",
      body: "Back.",
      revision: 0,
    });
    expect((await board.listKnowledge("demo"))[0]).toMatchObject({ revision: 3, body: "Back.\n" });
    await expect(
      board.writeKnowledge(REV, { project: "demo", topic: "testing", body: "Old.", revision: 1 }),
    ).rejects.toMatchObject({ code: "INVALID_STATE" });

    // A topic written before revisions reads as revision 0 and keeps its author.
    await mkdir(board.paths.societyKnowledge(), { recursive: true });
    await writeFile(
      board.paths.societyKnowledgeFile("norms"),
      "---\ntopic: norms\nproject: null\nupdatedBy: user\nupdatedAt: '2026-09-30T05:19:26.611Z'\n---\nBe brief.\n",
    );
    expect(await board.listKnowledge(null)).toEqual([
      {
        topic: "norms",
        project: null,
        revision: 0,
        updatedBy: "user",
        updatedAt: "2026-09-30T05:19:26.611Z",
        body: "Be brief.\n",
      },
    ]);
    await expect(
      board.writeKnowledge(USER, { project: null, topic: "norms", body: "Briefer.", revision: 1 }),
    ).rejects.toMatchObject({ code: "INVALID_STATE" });
    const norms = await board.writeKnowledge(USER, {
      project: null,
      topic: "norms",
      body: "Briefer.",
      revision: 0,
    });
    expect(norms).toMatchObject({ revision: 1, updatedBy: "user" });
  });

  it("edits a knowledge topic in place and answers with the stored text's hash, not the text", async () => {
    const { board } = await society();
    const topic = { project: "demo", topic: "testing" };
    await board.invoke(ENG, "write_knowledge", {
      ...topic,
      body: "# Testing\n\n- Run the tests with uv.\n- Fixtures: none.\n- Café: open.",
      revision: 0,
    });
    const answer = await board.invoke(REV, "write_knowledge", {
      ...topic,
      // The second edit's old text is there only once the first is made, and `$&` is plain text.
      edits: [
        { old: "- Fixtures: none.\n", new: "- Fixtures: tests/data.\n" },
        { old: "tests/data", new: "tests/$&" },
        { old: "- Run the tests with uv.\n", new: "" },
      ],
      revision: 1,
    });
    const file = await readFile(board.paths.projectKnowledgeFile("demo", "testing"), "utf8");
    const stored = "# Testing\n\n- Fixtures: tests/$&.\n- Café: open.\n";
    expect(file.endsWith(`\n---\n${stored}`)).toBe(true);
    expect((await board.listKnowledge("demo"))[0]?.body).toBe(stored);
    expect(answer).toEqual({
      ...topic,
      revision: 2,
      updatedBy: "rev-1",
      updatedAt: now().toISOString(),
      bodySha256: createHash("sha256").update(stored).digest("hex"),
    });
    // The write is told as a whole text's is.
    expect((await board.readEvents(null)).at(-2)).toMatchObject({
      type: "knowledge.written",
      actor: "rev-1",
      payload: { ...topic, replaced: true, revision: 2 },
    });
    expect((await board.listChannel("demo/general")).at(-1)).toMatchObject({
      author: "rev-1",
      notice: { kind: "knowledge", action: "updated", topic: "testing" },
    });
  });

  it("edits a dashboard in place and answers with the stored text's hash, not the text", async () => {
    const { board } = await society();
    const begun = (await board.readDashboard("demo")).body;
    const answer = await board.invoke(ENG, "update_dashboard", {
      project: "demo",
      edits: [{ old: begun, new: "# Demo\n\nGreen." }],
      revision: 0,
    });
    const stored = "# Demo\n\nGreen.\n";
    const file = await readFile(board.paths.dashboard("demo"), "utf8");
    expect(file.endsWith(`\n---\n${stored}`)).toBe(true);
    expect(answer).toEqual({
      project: "demo",
      revision: 1,
      updatedBy: "eng-1",
      updatedAt: now().toISOString(),
      bodySha256: createHash("sha256").update(stored).digest("hex"),
    });
    expect((await board.readEvents(null)).at(-1)).toMatchObject({
      type: "dashboard.updated",
      payload: { project: "demo", revision: 1 },
    });
  });

  it("writes none of the edits when one's old text is not there exactly once, or no text is left", async () => {
    const { board } = await society();
    const { body, stored, refusal, verbs } = await twoTexts(board);
    const before = await stored();
    for (const { verb, where, subject } of verbs) {
      const cases = [
        // The first edit took the second's old text away.
        [[RETITLED, { old: "# Notes", new: "x" }], `edit 2 of 2 to ${subject} matched 0 times`],
        [
          [RETITLED, { old: "port", new: "x" }, RETITLED],
          `edit 2 of 3 to ${subject} matched 2 times`,
        ],
        [[{ old: body, new: "" }], `the edits leave ${subject} empty`],
      ] as const;
      for (const [edits, words] of cases) {
        expect(await refusal(verb, { ...where, edits, revision: 1 })).toMatchObject({
          code: "VALIDATION",
          message: expect.stringContaining(words),
        });
      }
    }
    expect(await stored()).toEqual(before);
  });

  it("refuses edits over a stale revision with the current text, and edits to a topic not there", async () => {
    const { board } = await society();
    const { body, stored, refusal, verbs } = await twoTexts(board);
    const before = await stored();
    for (const { verb, where, subject } of verbs) {
      expect(await refusal(verb, { ...where, edits: [RETITLED], revision: 0 })).toMatchObject({
        code: "INVALID_STATE",
        message: expect.stringMatching(
          new RegExp(`^${subject} is at revision 1, updated by eng-1 .*\\n\\n${body}$`),
        ),
      });
    }
    for (const revision of [0, 1]) {
      const input = { project: "demo", topic: "new", edits: [RETITLED], revision };
      expect(await refusal("write_knowledge", input)).toMatchObject({
        code: "INVALID_STATE",
        message: expect.stringContaining("demo has no knowledge topic new to edit"),
      });
    }
    expect((await board.listKnowledge("demo")).map((each) => each.topic)).toEqual(["notes"]);
    expect(await stored()).toEqual(before);
  });

  it("writes nothing for a call with both a whole text and edits, or neither", async () => {
    const { board } = await society();
    const { stored, refusal, verbs } = await twoTexts(board);
    const before = await stored();
    for (const { verb, where } of verbs) {
      for (const text of [{ body: "x", edits: [RETITLED] }, {}]) {
        expect(await refusal(verb, { ...where, ...text, revision: 1 })).toMatchObject({
          name: "ZodError",
          message: expect.stringContaining("pass exactly one of body, the whole text, and edits"),
        });
      }
    }
    expect(await stored()).toEqual(before);
  });

  it("reads a skill's index line from its description, else from its body, never from another key", async () => {
    const { board } = await society();
    await mkdir(board.paths.agentSkill("eng-1", "old-keys"), { recursive: true });
    await writeFile(
      board.paths.agentSkillFile("eng-1", "old-keys"),
      "---\nname: old-keys\nsummary: Not an index line\n---\n# Old keys\n\nRead the body.\n",
      "utf8",
    );
    expect((await board.listAgentSkills("eng-1")).map((s) => [s.name, s.summary])).toEqual([
      ["old-keys", "Read the body."],
    ]);
  });

  it("tells whether a citizen wrote its memory and profile past the templates it was added with", async () => {
    const { board } = await society();
    expect(await board.readHomeWritten("eng-1")).toEqual({ memory: false, profile: false });
    const memory = board.paths.agentMemoryCore("eng-1");
    const profile = board.paths.agentProfile("eng-1");
    // A lesson under the template's heading is written; the template saved again is not.
    const template = await readFile(memory, "utf8");
    await writeFile(memory, `${template}\n- The user prefers small pull requests.\n`, "utf8");
    await writeFile(profile, `${await readFile(profile, "utf8")}\n\n`, "utf8");
    expect(await board.readHomeWritten("eng-1")).toEqual({ memory: true, profile: false });
    // A profile without frontmatter counts, and a missing or blank file does not.
    await writeFile(profile, "I build web apps.\n", "utf8");
    await rm(memory);
    expect(await board.readHomeWritten("eng-1")).toEqual({ memory: false, profile: true });
    await writeFile(profile, "\n\n", "utf8");
    expect(await board.readHomeWritten("eng-1")).toEqual({ memory: false, profile: false });
  });

  it("ends a conversation's session on a runner, keeping the runner's name and no session for the CLI", async () => {
    const { board } = await society();
    // A home where no session began yet records the runner the ended one ran on.
    await board.endSession("eng-1", "demo", "claude", "pod");
    expect(await board.readSessions("eng-1", "demo")).toEqual({ runner: "pod" });
    // On the same runner it keeps another CLI's session.
    await board.writeSession("eng-1", "demo", "codex", "codex-session", "pod");
    await board.writeSession("eng-1", "demo", "claude", "claude-session", "pod");
    await board.endSession("eng-1", "demo", "claude", "pod");
    expect(await board.readSessions("eng-1", "demo")).toEqual({
      codex: "codex-session",
      runner: "pod",
    });
    // On another runner the record of the first goes whole, as a session written there replaces it.
    await board.endSession("eng-1", "demo", "claude", "far");
    expect(await board.readSessions("eng-1", "demo")).toEqual({ runner: "far" });
    // Beside a thread's record, which it leaves alone.
    await board.writeSession("eng-1", "demo", "claude", "thread-session", "pod", "#dev");
    await board.endSession("eng-1", "demo", "claude", "pod");
    expect(await board.readSessions("eng-1", "demo", "#dev")).toEqual({
      claude: "thread-session",
      runner: "pod",
    });
  });

  it("reads a citizen's skills, profile, and memory whose frontmatter does not parse", async () => {
    const { board } = await society();
    // A colon in an unquoted value, as a live front desk wrote it in a reflection.
    const broken =
      "---\nname: staff-new-area\ndescription: Staff a new project: check roles first\n---\n";
    await mkdir(board.paths.agentSkill("eng-1", "staff-new-area"), { recursive: true });
    await writeFile(
      board.paths.agentSkillFile("eng-1", "staff-new-area"),
      `${broken}\n# Staffing\n\nPropose the role, then the member.\n`,
      "utf8",
    );
    await writeFile(
      board.paths.agentProfile("eng-1"),
      `${broken}\n# Profile\n\nI build.\n`,
      "utf8",
    );
    await writeFile(
      board.paths.agentMemoryCore("eng-1"),
      `${broken}\n# Core\n\nKeep it short.\n`,
      "utf8",
    );

    // Every read says so, not only the first: gray-matter's cache once turned the second into empty frontmatter.
    for (let read = 0; read < 2; read += 1) {
      expect(await board.listAgentSkills("eng-1")).toMatchObject([
        {
          name: "staff-new-area",
          summary: expect.stringMatching(
            /^its frontmatter does not parse \(.+\), so fix the file$/,
          ),
        },
      ]);
    }
    expect(await board.readMemoryCore("eng-1")).toContain("description: Staff a new project");
    expect(await board.readMemoryCore("eng-1")).toContain("Keep it short.");

    // The roster is rebuilt at a turn's end, which an unreadable skill once failed halfway.
    const turn = turnIn(undefined, "2026-09-28T10:05:00.000Z");
    await board.beginTurn(turn);
    await board.finishTurn({
      ...turn,
      endedAt: "2026-09-28T10:06:00.000Z",
      exitReason: "completed",
    });
    const member = (await board.listMembers()).find((m) => m.name === "eng-1");
    expect(member?.skills).toEqual(["staff-new-area"]);
    expect(member?.profile).toContain("I build.");
    expect((await board.readEvents(null)).at(-1)?.type).toBe("turn.completed");
  });

  it("opens a channel for a workstream, files its tasks there, and archives it once they are done", async () => {
    const { board } = await society();
    await board.addAgent(USER, { name: "stew", role: "steward", cli: "claude" });
    const STEW: Actor = { name: "stew", role: "steward" };

    // The planners open channels; a work role proposes one instead.
    await expect(
      board.createChannel(ENG, { project: "demo", name: "release-1", purpose: "x" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    const ref = await board.createChannel(STEW, {
      project: "demo",
      name: "release-1",
      purpose: "Release 0.1.0, which @eng-1 cuts",
    });
    expect(ref).toBe("demo/release-1");
    await expect(
      board.createChannel(USER, { project: "demo", name: "release-1", purpose: "again" }),
    ).rejects.toMatchObject({ code: "ALREADY_EXISTS" });
    // Its opener follows it, and nobody else until they choose to: the board announces it in the
    // project's general, writing the purpose's mentions as plain names, so the notice wakes nobody.
    expect((await board.readAgent("stew")).subscriptions).toContain(ref);
    for (const name of ["eng-1", "rev-1"]) {
      expect((await board.readAgent(name)).subscriptions).not.toContain(ref);
    }
    expect((await board.listChannel("demo/general")).at(-1)).toMatchObject({
      author: "board",
      body: "Channel demo/release-1 opened by stew: Release 0.1.0, which eng-1 cuts. Subscribe to it to follow its posts; its tasks and mentions reach whoever they concern either way.\n",
      mentions: [],
    });
    expect((await board.listChannel(ref)).at(0)).toMatchObject({ mentions: [] });
    await board.subscribe(ENG, { channel: ref });
    await board.subscribe(REV, { channel: ref });

    // A task filed there hangs its thread there; a channel that does not exist takes none.
    const task = await board.createTask(USER, {
      project: "demo",
      title: "cut the release",
      channel: "release-1",
    });
    expect(task.channel).toBe("release-1");
    expect((await board.readThread(task.id)).channel).toBe(ref);
    expect((await board.createTask(USER, { project: "demo", title: "elsewhere" })).channel).toBe(
      "general",
    );
    await expect(
      board.createTask(USER, { project: "demo", title: "lost", channel: "release-9" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    const topic = await board.openThread(REV, { channel: ref, title: "changelog wording" });

    // Archiving waits for its tasks, and never takes a channel the board itself uses.
    await expect(
      board.archiveChannel(USER, { channel: ref, reason: "shipped" }),
    ).rejects.toMatchObject({ code: "INVALID_STATE" });
    await expect(
      board.archiveChannel(USER, { channel: "demo/general", reason: "x" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      board.archiveChannel(USER, { channel: "governance", reason: "x" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await board.updateTask(USER, { task_id: task.id, status: "abandoned" });
    const archived = await board.archiveChannel(STEW, { channel: ref, reason: "0.1.0 shipped" });
    expect(archived).toMatchObject({ name: "release-1", by: "stew", reason: "0.1.0 shipped" });

    // Its threads close, nobody follows it, and it takes nothing new, while its history reads.
    expect((await board.readThread(topic.id)).state).toBe("closed");
    for (const name of ["eng-1", "rev-1"]) {
      expect((await board.readAgent(name)).subscriptions).not.toContain(ref);
    }
    expect((await board.listChannels()).find((each) => each.ref === ref)).toMatchObject({
      archived: { reason: "0.1.0 shipped" },
    });
    expect((await board.listChannel(ref)).at(0)?.body).toContain("Channel demo/release-1 opened");
    await expect(board.postMessage(ENG, { channel: ref, body: "late" })).rejects.toMatchObject({
      code: "INVALID_STATE",
    });
    await expect(
      board.createTask(USER, { project: "demo", title: "late", channel: "release-1" }),
    ).rejects.toMatchObject({ code: "INVALID_STATE" });
    await expect(board.subscribe(ENG, { channel: ref })).rejects.toMatchObject({
      code: "INVALID_STATE",
    });
    await expect(
      board.createChannel(USER, { project: "demo", name: "release-1", purpose: "reuse" }),
    ).rejects.toMatchObject({ code: "ALREADY_EXISTS" });
    expect((await board.listChannel("demo/general")).at(-1)).toMatchObject({
      author: "board",
      body: expect.stringContaining("Channel demo/release-1 is archived by stew"),
    });
    const events = await board.readEvents(null);
    expect(events.find((event) => event.type === "channel.archived")?.payload).toMatchObject({
      channel: ref,
      threadsClosed: [topic.id],
      unsubscribed: ["eng-1", "rev-1", "stew"],
    });

    // A newcomer follows general, and joining names the project's other open channels, never the
    // archived one; a society channel is announced in the society's general.
    await board.createChannel(USER, { project: "demo", name: "release-2", purpose: "0.2.0" });
    await board.addProject(USER, { slug: "other" });
    const { agent } = await board.addAgent(USER, {
      name: "eng-2",
      role: "engineer",
      cli: "claude",
      memberships: ["other"],
    });
    expect(agent.subscriptions).not.toContain("demo/dev");
    expect((await board.readAgent("user")).subscriptions).not.toContain("demo/release-2");
    const joined = await board.joinProject(USER, { project: "demo", agent: "eng-2" });
    expect(joined.subscriptions).toContain("demo/general");
    expect(joined.otherChannels).toEqual(["demo/dev", "demo/release-2"]);

    // A channel a proposal asked for is followed by its proposer once approved.
    const proposal = await board.propose(ENG, {
      kind: "channel",
      charter: { project: "demo", name: "perf", purpose: "Performance work" },
      rationale: "Benchmarks need a place.",
    });
    await board.approve(STEW, { proposal_id: proposal.id });
    expect((await board.readAgent("eng-1")).subscriptions).toContain("demo/perf");
    expect((await board.readAgent("stew")).subscriptions).not.toContain("demo/perf");
    expect(await board.createChannel(USER, { name: "releases", purpose: "All releases" })).toBe(
      "releases",
    );
    expect((await board.listChannel("general")).at(-1)?.body).toContain(
      "Channel releases opened by user: All releases.",
    );
  });

  it("resolves a relative data directory, so worktree and home paths never depend on a cwd", async () => {
    const relative = path.relative(process.cwd(), dir);
    expect(path.isAbsolute(relative)).toBe(false);
    const { board } = await Board.init(relative, { name: "relative" });
    expect(board.paths.dataDir).toBe(dir);
    expect((await board.listRoles()).map((role) => role.name).toSorted()).toEqual([
      "concierge",
      "steward",
      "user",
    ]);
    expect(path.isAbsolute(board.paths.agent("eng-1"))).toBe(true);
    expect((await Board.open(relative)).paths.agent("eng-1")).toBe(
      path.join(dir, "agents", "eng-1"),
    );
  });

  it("counts a turn's board actions from its transcript for the metrics", async () => {
    const { board } = await society();
    const finish = async (transcript: ReturnType<typeof result>[]) => {
      const turn = await board.beginTurn(turnIn(undefined, "2026-09-28T10:00:00.000Z"));
      await board.finishTurn(
        { ...turn, endedAt: "2026-09-28T10:01:00.000Z", exitReason: "completed" },
        transcript,
      );
    };
    // A post changes the board; a read, an image opened, a failed claim, and a shell command do not.
    await finish([result("mcp__board__post_message", true)]);
    await finish([
      result("Bash", true),
      result("mcp__board__get_task", true),
      result("mcp__board__read_image", true),
      result("mcp__board__claim_task", false),
    ]);
    // A turn that kept no transcript is counted apart.
    await finish([]);
    expect((await board.metrics("all")).idle).toMatchObject({
      turns: 2,
      idle: 1,
      unknown: 1,
      byAgent: [{ agent: "eng-1", role: "engineer", turns: 2, idle: 1 }],
    });
  });

  /** A finished turn of eng-1's, a minute long, with the steps its runner kept. */
  async function endTurn(
    board: Board,
    thread: Ulid | undefined,
    transcript: ReturnType<typeof result>[],
  ): Promise<void> {
    clock = new Date(clock.getTime() + 60_000);
    const turn = await board.beginTurn(turnIn(thread, clock.toISOString()));
    clock = new Date(clock.getTime() + 60_000);
    await board.finishTurn(
      { ...turn, endedAt: clock.toISOString(), exitReason: "completed" },
      transcript,
    );
  }

  /** The metrics as replaying the whole log gives them, every transcript read, as before the index. */
  async function replayed(board: Board, window: MetricsWindow) {
    const events = await board.readEvents(null, Number.MAX_SAFE_INTEGER);
    const actions = new Map<string, number | null>();
    for (const event of events) {
      const turnId = event.payload["turnId"];
      if (event.type === "turn.completed" && typeof turnId === "string") {
        const read = board.readTranscript(event.actor, turnId).then(boardActionsIn, () => null);
        actions.set(turnId, await read);
      }
    }
    const citizens = (await board.listAgents())
      .filter((agent) => agent.cli !== null)
      .map(({ name, role, memberships }) => ({ name, role, memberships }));
    const tasks = await board.listTasks("demo");
    return computeMetrics({
      events,
      tasks,
      citizens,
      actions,
      activeSignals: new Set(),
      window,
      now: clock,
    });
  }

  it("answers the metrics from its index, reading no log or transcript once seeded", async () => {
    const { board } = await society();
    const task = await board.createTask(USER, {
      project: "demo",
      title: "Ship the page",
      stages: [{ name: "draft" }, { name: "check" }],
    });
    await board.advanceTask(USER, { task_id: task.id });
    await board.updateTask(USER, { task_id: task.id, stage: "s1", note: "again" });
    await board.postMessage(USER, { channel: "demo/general", body: "@eng-1 look at this" });
    await endTurn(board, undefined, [result("mcp__board__post_message", true)]);
    await endTurn(board, task.id, [result("mcp__board__get_task", true)]);
    expect(await board.metrics("all")).toStrictEqual(await replayed(board, "all"));

    // After the first answer, each event is counted as it is appended: a stage renamed, a second
    // send-back, a mention and its answer, a turn without a transcript, and one with an action.
    await board.planTask(USER, {
      task_id: task.id,
      stages: [
        { id: "s1", name: "draft" },
        { id: "s2", name: "verify" },
      ],
    });
    await board.advanceTask(USER, { task_id: task.id });
    await board.updateTask(USER, { task_id: task.id, stage: "s1", note: "once more" });
    await board.postMessage(USER, { channel: "demo/general", body: "@eng-1 and this" });
    clock = new Date(clock.getTime() + 25 * 3_600_000);
    await endTurn(board, undefined, []);
    await endTurn(board, task.id, [result("mcp__board__claim_task", true)]);
    const logRead = vi.spyOn(EventLog.prototype, "readSince");
    const transcriptRead = vi.spyOn(board, "readTranscript");
    const answers = new Map<MetricsWindow, Awaited<ReturnType<Board["metrics"]>>>();
    for (const window of ["24h", "7d", "all"] as const) {
      answers.set(window, await board.metrics(window));
    }
    expect(logRead).not.toHaveBeenCalled();
    expect(transcriptRead).not.toHaveBeenCalled();
    logRead.mockRestore();
    transcriptRead.mockRestore();
    for (const [window, answer] of answers) {
      expect(answer).toStrictEqual(await replayed(board, window));
    }
    // Both send-backs left the stage now named verify, and the day's window holds the last two turns.
    expect(answers.get("all")?.sentBack.byStage).toEqual([
      { project: "demo", stage: "verify", count: 2 },
    ]);
    expect(answers.get("all")?.latency).toMatchObject({ mentions: 2, unanswered: 0 });
    expect(answers.get("24h")?.idle).toMatchObject({ turns: 1, idle: 0, unknown: 1 });
  });

  it("reads an older end's transcript once, at the metrics index's seed", async () => {
    const { board: older } = await society();
    await endTurn(older, undefined, [result("mcp__board__post_message", true)]);
    await endTurn(older, undefined, [result("mcp__board__get_task", true)]);
    // The log as a board from before ends carried their board actions left it.
    const file = older.paths.eventLog();
    const lines = (await readFile(file, "utf8")).split("\n").map((line) => {
      if (line === "") {
        return line;
      }
      const logged = z.object({ payload: z.record(z.string(), z.unknown()) }).passthrough();
      const event = logged.parse(JSON.parse(line));
      const { boardActions: _counted, ...payload } = event.payload;
      return JSON.stringify({ ...event, payload });
    });
    expect(lines.filter((line) => line.includes('"boardActions"'))).toEqual([]);
    await writeFile(file, lines.join("\n"));
    const board = await Board.open(dir, { now });
    const transcriptRead = vi.spyOn(board, "readTranscript");
    expect((await board.metrics("all")).idle).toMatchObject({ turns: 2, idle: 1, unknown: 0 });
    expect(transcriptRead).toHaveBeenCalledTimes(2);
    expect((await board.metrics("all")).idle).toMatchObject({ turns: 2, idle: 1, unknown: 0 });
    expect(transcriptRead).toHaveBeenCalledTimes(2);
  });

  it("counts once an event appended while the metrics index reads the log", async () => {
    const { board } = await society();
    await board.postMessage(USER, { channel: "demo/general", body: "@eng-1 first" });
    const seeding = board.indexMetrics();
    await board.postMessage(USER, { channel: "demo/general", body: "@eng-1 second" });
    await endTurn(board, undefined, [result("mcp__board__post_message", true)]);
    await seeding;
    const answer = await board.metrics("all");
    expect(answer.latency).toMatchObject({ mentions: 2, unanswered: 0 });
    expect(answer).toStrictEqual(await replayed(board, "all"));
  });

  /** A finished turn of eng-1's at home, a minute long, ended as `how` says. */
  async function endWith(
    board: Board,
    how: Partial<Pick<TurnRecord, "exitReason" | "error" | "usage" | "trigger">>,
  ): Promise<void> {
    clock = new Date(clock.getTime() + 60_000);
    const turn = await board.beginTurn(turnIn(undefined, clock.toISOString()));
    clock = new Date(clock.getTime() + 60_000);
    await board.finishTurn({
      ...turn,
      endedAt: clock.toISOString(),
      exitReason: "completed",
      ...how,
    });
  }

  it("answers the tokens from the metrics index, reading no log or transcript once seeded", async () => {
    const { board } = await society();
    await endWith(board, { usage: tokens(10) });
    // A failed turn, one without a count, and a reflection are turns all the same.
    await endWith(board, { exitReason: "error", error: "boom", usage: tokens(20) });
    await endWith(board, {});
    await endWith(board, {
      trigger: { kind: "reflection", fromUser: false, reason: "scheduled" },
      usage: tokens(30),
    });
    // Two days on, so the day's window holds only what follows.
    clock = new Date(clock.getTime() + 2 * 86_400_000);
    await endWith(board, { usage: tokens(40) });
    await board.indexMetrics();
    await endWith(board, { exitReason: "timeout", usage: tokens(50) });
    const logRead = vi.spyOn(EventLog.prototype, "readSince");
    const transcriptRead = vi.spyOn(board, "readTranscript");
    const answers = new Map<MetricsWindow, Awaited<ReturnType<Board["tokenUse"]>>>();
    for (const window of ["24h", "7d", "all"] as const) {
      answers.set(window, await board.tokenUse(window));
    }
    expect(logRead).not.toHaveBeenCalled();
    expect(transcriptRead).not.toHaveBeenCalled();
    logRead.mockRestore();
    transcriptRead.mockRestore();
    const events = await board.readEvents(null, Number.MAX_SAFE_INTEGER);
    for (const [window, answer] of answers) {
      expect(answer).toStrictEqual(tokenUse(events, window, clock));
    }
    expect(answers.get("all")?.citizens).toEqual([
      { agent: "eng-1", turns: 6, withUsage: 5, usage: tokens(150) },
    ]);
    expect(answers.get("24h")?.citizens).toEqual([
      { agent: "eng-1", turns: 2, withUsage: 2, usage: tokens(90) },
    ]);
  });

  it("counts once a turn's end appended while the index reads the log, wherever the clock stands", async () => {
    const { board } = await society();
    await endWith(board, { usage: tokens(10) });
    clock = new Date(clock.getTime() + 2 * 86_400_000);
    await endWith(board, { usage: tokens(20) });
    const latest = clock;
    const logRead = vi
      .spyOn(EventLog.prototype, "readSince")
      .mockImplementationOnce(async (since, limit) => {
        // Once the index listens: an end the read takes, then one it misses, logged as the clock
        // steps back a day and a half, before the day's window and after the ends in it.
        await endWith(board, { usage: tokens(30) });
        const events = await board.readEvents(since, limit);
        clock = new Date(clock.getTime() - 36 * 3_600_000);
        await endWith(board, { exitReason: "error", error: "boom", usage: tokens(40) });
        return events;
      });
    await board.indexMetrics();
    const seeded = logRead.mock.calls.length;
    clock = new Date(latest.getTime() + 3_600_000);
    const answers = new Map<MetricsWindow, Awaited<ReturnType<Board["tokenUse"]>>>();
    for (const window of ["24h", "7d", "all"] as const) {
      answers.set(window, await board.tokenUse(window));
    }
    expect(logRead.mock.calls.length).toBe(seeded);
    logRead.mockRestore();
    const events = await board.readEvents(null, Number.MAX_SAFE_INTEGER);
    for (const [window, answer] of answers) {
      expect(answer).toStrictEqual(tokenUse(events, window, clock));
    }
    expect(answers.get("all")?.citizens).toEqual([
      { agent: "eng-1", turns: 4, withUsage: 4, usage: tokens(100) },
    ]);
    expect(answers.get("24h")?.citizens).toEqual([
      { agent: "eng-1", turns: 2, withUsage: 2, usage: tokens(50) },
    ]);
  });

  it("answers the signals from the metrics index as the log's read does, reading no log once seeded", async () => {
    const { board } = await society();
    // Before the seed: signals this board logged, a turn's end, and lines an older board wrote,
    // two of which the signal schema refuses.
    for (let n = 0; n < 300; n += 1) {
      await board.publishSignal(signal(n, n % 2 === 0 ? { project: "demo", taskId: ulid() } : {}));
    }
    await endWith(board, {});
    const raw = async (payload: Record<string, unknown>) =>
      writeFile(
        board.paths.eventLog(),
        `${JSON.stringify({ id: ulid(), ts: clock.toISOString(), type: "ops.signal", actor: "board", payload })}\n`,
        { flag: "a" },
      );
    await raw({ kind: "backlog", key: "older", summary: "an older board's signal", value: 1 });
    await raw({ kind: "a kind no board logs", key: "k", summary: "s", value: 1 });
    await raw({ kind: "backlog", key: "k", summary: "no value" });
    await board.indexMetrics();
    // After it: signals this process appends, some handed over with fields undefined, which the
    // log's line leaves out.
    for (let n = 300; n < 600; n += 1) {
      await board.publishSignal(
        signal(
          n,
          n % 5 === 0
            ? { project: undefined, taskId: undefined, wakes: undefined }
            : { wakes: n % 2 === 0 },
        ),
      );
    }
    const logRead = vi.spyOn(EventLog.prototype, "readSince");
    const transcriptRead = vi.spyOn(board, "readTranscript");
    // None, one, the API's default, the turn host's read, all, one past all, and far past.
    const limits = [0, 1, 100, 501, 601, 602, 10_000];
    const answers = [];
    for (const limit of limits) {
      answers.push(await board.listSignals(limit));
    }
    expect(logRead).not.toHaveBeenCalled();
    expect(transcriptRead).not.toHaveBeenCalled();
    logRead.mockRestore();
    transcriptRead.mockRestore();
    // The same records in the same order as a board with no index reads from the log.
    const reopened = await Board.open(dir, { now });
    for (const [at, limit] of limits.entries()) {
      expect(answers[at], `limit ${limit}`).toStrictEqual(await reopened.listSignals(limit));
    }
    const all = answers[0] ?? [];
    expect(all).toHaveLength(601);
    expect(all.map((record) => record.signal.summary)).toContain("an older board's signal");
    expect(answers[3]?.[0]?.signal.summary).toBe("signal 100");
    expect(answers[1]?.map((record) => record.signal.summary)).toEqual(["signal 599"]);
    const handed = all.find((record) => record.signal.summary === "signal 300");
    expect(Object.keys(handed?.signal ?? {})).toEqual(["kind", "key", "summary", "value"]);
  });

  it("reads the signals from the log, seeding no index, while the process has none", async () => {
    const { board } = await society();
    await board.publishSignal(signal(1));
    // A turn's end whose board actions a seed would read from its transcript.
    await endWith(board, {});
    const seed = vi.spyOn(board, "indexMetrics");
    const logRead = vi.spyOn(EventLog.prototype, "readSince");
    const transcriptRead = vi.spyOn(board, "readTranscript");
    const read = await board.listSignals();
    expect(read.map((record) => record.signal.summary)).toEqual(["signal 1"]);
    expect(seed).not.toHaveBeenCalled();
    expect(logRead).toHaveBeenCalledTimes(1);
    expect(transcriptRead).not.toHaveBeenCalled();
    // A seed would have read it.
    await board.indexMetrics();
    expect(transcriptRead).toHaveBeenCalled();
  });

  it("answers the signals once a seed under way ends, and from the log when it failed", async () => {
    const { board } = await society();
    await board.publishSignal(signal(1));
    const logRead = vi
      .spyOn(EventLog.prototype, "readSince")
      .mockImplementationOnce(async (since, limit) => {
        // Once the index listens: a signal the read takes, then one it misses.
        await board.publishSignal(signal(2));
        const events = await board.readEvents(since, limit);
        await board.publishSignal(signal(3));
        return events;
      });
    const seeding = board.indexMetrics();
    const asked = board.listSignals();
    const [, answer] = await Promise.all([seeding, asked]);
    expect(answer.map((record) => record.signal.summary)).toEqual([
      "signal 1",
      "signal 2",
      "signal 3",
    ]);
    // The seed's read and the one it made inside the mock, and none for the ask.
    expect(logRead).toHaveBeenCalledTimes(2);
    logRead.mockRestore();
    // Another board, whose seed fails while the ask waits for it.
    const reopened = await Board.open(dir, { now });
    const failing = vi
      .spyOn(EventLog.prototype, "readSince")
      .mockRejectedValueOnce(new Error("the disk went away"));
    const failed = reopened.indexMetrics();
    const fallback = reopened.listSignals();
    await expect(failed).rejects.toThrow("the disk went away");
    expect(await fallback).toStrictEqual(answer);
    expect(failing).toHaveBeenCalledTimes(2);
    failing.mockRestore();
  });

  /** A finished turn of `agent`'s at home, a minute long, ended as `how` says. */
  async function turnOf(
    board: Board,
    agent: string,
    how: Partial<Pick<TurnRecord, "exitReason" | "error" | "trigger">> = {},
  ): Promise<void> {
    clock = new Date(clock.getTime() + 60_000);
    const turn = await board.beginTurn({
      ...turnIn(undefined, clock.toISOString()),
      agent,
      ...(how.trigger === undefined ? {} : { trigger: how.trigger }),
    });
    clock = new Date(clock.getTime() + 60_000);
    await board.finishTurn({
      ...turn,
      endedAt: clock.toISOString(),
      exitReason: "completed",
      ...how,
    });
  }

  /** Lines another process wrote: a turn whose start is missing, ends naming a heartbeat or not, and an end the history refuses. */
  async function olderTurns(board: Board): Promise<void> {
    const raw = async (id: string, type: string, payload: Record<string, unknown>) =>
      writeFile(
        board.paths.eventLog(),
        `${JSON.stringify({ id, ts: clock.toISOString(), type, actor: "eng-1", payload })}\n`,
        { flag: "a" },
      );
    const where = { project: "demo", trigger: "heartbeat" };
    const [missing, own, startOnly] = [ulid(), ulid(), ulid()];
    await raw(ulid(), "turn.completed", { ...where, turnId: missing, exitReason: "completed" });
    await raw(ulid(), "turn.started", { ...where, turnId: own, heartbeat: "waiting" });
    await raw(ulid(), "turn.completed", { ...where, turnId: own, heartbeat: "unread" });
    await raw(ulid(), "turn.started", { ...where, turnId: startOnly, heartbeat: "held" });
    // Out of the log's order: an id older than every line before it.
    await raw(ulid(Date.parse("2026-01-01T00:00:00.000Z")), "turn.completed", {
      ...where,
      turnId: startOnly,
      summary: "a line out of order",
    });
    await raw(ulid(), "turn.completed", { unreadable: true });
  }

  it("answers a citizen's turns from the metrics index as the log's read does, reading only their lines once seeded", async () => {
    const { board } = await society();
    // Before the seed: more of eng-1's turns than the API's default, some failed and some
    // heartbeats, one of rev-1's, and lines another process wrote.
    for (let n = 0; n < 55; n += 1) {
      await turnOf(
        board,
        "eng-1",
        n % 7 === 0
          ? { exitReason: "error", error: "boom" }
          : n % 5 === 0
            ? { trigger: heartbeat("held") }
            : {},
      );
    }
    await turnOf(board, "rev-1");
    await olderTurns(board);
    await board.indexMetrics();
    // After it: turns this process logs, of both.
    for (let n = 0; n < 5; n += 1) {
      await turnOf(board, n % 2 === 0 ? "eng-1" : "rev-1");
    }
    const logRead = vi.spyOn(EventLog.prototype, "readSince");
    const linesRead = vi.spyOn(EventLog.prototype, "readIds");
    const transcriptRead = vi.spyOn(board, "readTranscript");
    // None, one, the API's default, the triage's, all, one past all, far past, and NaN.
    const asks = ["eng-1", "rev-1", "nobody"].flatMap((agent) =>
      [0, 1, 50, 5_000, 61, 62, 10_000, Number.NaN].map((limit) => ({ agent, limit })),
    );
    const answers = [];
    for (const { agent, limit } of asks) {
      const before = linesRead.mock.calls.length;
      const answer = await board.listTurns(agent, limit);
      // Only the lines of the entries it gives.
      expect(
        linesRead.mock.calls.slice(before).flatMap(([ids]) => ids),
        `${agent}, limit ${limit}`,
      ).toEqual(answer.map((entry) => entry.id));
      answers.push(answer);
    }
    expect(logRead).not.toHaveBeenCalled();
    expect(transcriptRead).not.toHaveBeenCalled();
    logRead.mockRestore();
    linesRead.mockRestore();
    transcriptRead.mockRestore();
    // The same entries in the same order as a board with no index reads from the log.
    const reopened = await Board.open(dir, { now });
    for (const [at, { agent, limit }] of asks.entries()) {
      expect(answers[at], `${agent}, limit ${limit}`).toStrictEqual(
        await reopened.listTurns(agent, limit),
      );
    }
    const all = answers[0] ?? [];
    expect(all).toHaveLength(61);
    expect(answers[2]).toHaveLength(50);
    expect(answers[8]).toHaveLength(3);
    // The turn whose start is missing has no start; an end's own heartbeat goes before its
    // start's; a start's goes to an end that names none, read out of the log's order.
    const older = all.filter((entry) => entry.trigger === "heartbeat" && entry.costUsd === 0);
    expect(
      older
        .slice(-3)
        .map((entry) => [entry.heartbeat, entry.startedAt === undefined, entry.summary]),
    ).toEqual([
      [undefined, true, null],
      ["unread", false, null],
      ["held", false, "a line out of order"],
    ]);
  });

  it("reads a citizen's turns from the log when it no longer holds a line the index kept", async () => {
    const { board } = await society();
    for (let n = 0; n < 4; n += 1) {
      await turnOf(board, "eng-1");
    }
    await board.indexMetrics();
    const kept = await board.listTurns("eng-1");
    // The log replaced by one without its second turn's end.
    const file = board.paths.eventLog();
    const gone = kept[1]?.id ?? "";
    const lines = (await readFile(file, "utf8")).split("\n");
    await writeFile(file, lines.filter((line) => !line.includes(gone)).join("\n"));
    const logRead = vi.spyOn(EventLog.prototype, "readSince");
    const read = await board.listTurns("eng-1");
    expect(logRead).toHaveBeenCalledTimes(1);
    logRead.mockRestore();
    expect(read.map((entry) => entry.id)).toEqual(
      kept.filter((entry) => entry.id !== gone).map((entry) => entry.id),
    );
    expect(read).toStrictEqual(await (await Board.open(dir, { now })).listTurns("eng-1"));
  });

  it("reads a citizen's turns from the log, seeding no index, while the process has none, and waits for a seed under way", async () => {
    const { board } = await society();
    await turnOf(board, "eng-1");
    const seed = vi.spyOn(board, "indexMetrics");
    const logRead = vi.spyOn(EventLog.prototype, "readSince");
    const linesRead = vi.spyOn(EventLog.prototype, "readIds");
    expect(await board.listTurns("eng-1")).toHaveLength(1);
    expect(seed).not.toHaveBeenCalled();
    expect(logRead).toHaveBeenCalledTimes(1);
    expect(linesRead).not.toHaveBeenCalled();
    seed.mockRestore();
    logRead.mockRestore();
    // A seed under way, during whose read a turn ends: the ask waits for it, then reads lines.
    const seeding = vi
      .spyOn(EventLog.prototype, "readSince")
      .mockImplementationOnce(async (since, limit) => {
        const events = await board.readEvents(since, limit);
        await turnOf(board, "eng-1");
        return events;
      });
    const seeded = board.indexMetrics();
    const asked = board.listTurns("eng-1");
    const [, answer] = await Promise.all([seeded, asked]);
    expect(answer).toHaveLength(2);
    expect(seeding).toHaveBeenCalledTimes(2);
    expect(linesRead).toHaveBeenCalledTimes(1);
    seeding.mockRestore();
    linesRead.mockRestore();
    // Another board, whose seed fails while the ask waits for it.
    const reopened = await Board.open(dir, { now });
    const failing = vi
      .spyOn(EventLog.prototype, "readSince")
      .mockRejectedValueOnce(new Error("the disk went away"));
    const failed = reopened.indexMetrics();
    const fallback = reopened.listTurns("eng-1");
    await expect(failed).rejects.toThrow("the disk went away");
    expect(await fallback).toStrictEqual(answer);
    expect(failing).toHaveBeenCalledTimes(2);
    failing.mockRestore();
  });

  it("names a task finished, sent back, or blocked while the metrics read the tasks they name", async () => {
    const { board } = await society();
    const stages = [{ name: "draft" }, { name: "check" }];
    const titled = (title: string) => board.createTask(USER, { project: "demo", title, stages });
    const t0 = await titled("Task 0");
    const t1 = await titled("Task 1");
    const t2 = await titled("Task 2");
    const t3 = await titled("Task 3");
    const t4 = await titled("Task 4");
    for (const task of [t0, t0, t1, t2, t4]) {
      await board.advanceTask(USER, { task_id: task.id });
    }
    await board.indexMetrics();
    // Reading each task of a chain makes the index name the next, which only a later round reads:
    // the second finishes, the third is sent back from check, the fourth blocked, the fifth finished.
    const next = new Map<string, () => Promise<unknown>>([
      [t0.id, () => board.advanceTask(USER, { task_id: t1.id })],
      [t1.id, () => board.updateTask(USER, { task_id: t2.id, stage: "s1", note: "again" })],
      [
        t2.id,
        () =>
          board.publishSignal({
            kind: "blocked_capability",
            key: `blocked_capability:${t3.id}`,
            summary: "needs gpu and no connected runner offers it",
            value: 1,
            project: "demo",
            taskId: t3.id,
          }),
      ],
      [t3.id, () => board.advanceTask(USER, { task_id: t4.id })],
    ]);
    const find = board.findTask.bind(board);
    // A verb's own reads pass while it writes.
    let writing = false;
    const read = vi.spyOn(board, "findTask").mockImplementation(async (id) => {
      const write = writing ? undefined : next.get(id);
      if (write !== undefined) {
        next.delete(id);
        writing = true;
        await write();
        writing = false;
      }
      return find(id);
    });
    const answer = await board.metrics("all");
    expect({
      busiest: answer.messages.busiest.map(({ title }) => title),
      byStage: answer.sentBack.byStage,
      blocked: answer.blocked.map(({ title }) => title),
      unwritten: [...next.keys()],
    }).toEqual({
      busiest: ["Task 0", "Task 1", "Task 4"],
      byStage: [{ project: "demo", stage: "check", count: 1 }],
      blocked: ["Task 3"],
      unwritten: [],
    });
    // A read a task's write overtook is not kept, so the next ask reads it again; the third task's
    // was overtaken by a signal alone, which writes no task.
    read.mockClear();
    expect(await board.metrics("all")).toStrictEqual(answer);
    expect(read.mock.calls).toEqual([[t0.id], [t1.id], [t3.id]]);
    read.mockRestore();
    expect(answer).toStrictEqual(await replayed(board, "all"));
  });

  it("lets a citizen set a cron for itself where its turn is, and only planners one for another", async () => {
    const { board } = await society();
    // Set from a turn in demo's dev channel, a cron fires in that conversation.
    const own = await board.createCron(
      { ...ENG, scope: "demo", channel: "dev" },
      { title: "Check the deploy", note: "Read the deploy log.", cron: "*/30 * * * *" },
    );
    expect(own).toMatchObject({
      agent: "eng-1",
      scope: "demo",
      channel: "dev",
      schedule: { cron: "*/30 * * * *" },
      createdBy: "eng-1",
      since: "2026-09-28T10:00:00.000Z",
      failures: 0,
      note: "Read the deploy log.",
    });
    // Outside any turn, a cron fires at home outside projects.
    expect(
      (await board.createCron(ENG, { title: "Daily", note: "Summarize.", cron: "0 9 * * *" }))
        .scope,
    ).toBe("society");
    await expect(
      board.createCron(ENG, { title: "x", note: "x", cron: "0 9 * * *", agent: "rev-1" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(board.updateCron(REV, { cron_id: own.id, paused: true })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    // The user takes no turns, so it names the citizen; a planner may wake anyone.
    await expect(
      board.createCron(USER, { title: "x", note: "x", cron: "0 9 * * *" }),
    ).rejects.toMatchObject({ code: "INVALID_STATE" });
    const thread = await board.openThread(ENG, { channel: "demo/general", title: "Release" });
    const forRev = await board.createCron(USER, {
      title: "Weekly",
      note: "Review the week.",
      cron: "0 9 * * 1",
      timezone: "asia/shanghai",
      agent: "rev-1",
      thread_id: thread.id,
    });
    expect(forRev).toMatchObject({
      agent: "rev-1",
      scope: "demo",
      thread: thread.id,
      schedule: { cron: "0 9 * * 1", timezone: "Asia/Shanghai" },
    });
    expect((await board.listCrons()).map((cron) => cron.id)).toHaveLength(3);
    expect(
      (await board.readEvents(null)).filter((event) => event.type === "cron.created"),
    ).toHaveLength(3);
  });

  it("refuses a cron that fires too often, never, in the past, or with two schedules", async () => {
    const { board } = await society();
    const set = (input: Record<string, string>) =>
      board.createCron(ENG, { title: "t", note: "n", ...input });
    await expect(set({ cron: "*/5 * * * *" })).rejects.toMatchObject({
      code: "VALIDATION",
      message: expect.stringContaining("at most every 15 minutes"),
    });
    await expect(set({ cron: "0,10 9 * * *" })).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(set({ cron: "0 0 31 2 *" })).rejects.toMatchObject({
      message: expect.stringContaining("no time to come"),
    });
    await expect(set({ cron: "61 * * * *" })).rejects.toThrow(/five-field cron expression/);
    await expect(set({ cron: "0 9 * * *", timezone: "Mars/Olympus" })).rejects.toThrow(
      /not a time zone/,
    );
    await expect(set({ at: "2026-09-28T09:00:00Z" })).rejects.toMatchObject({
      message: expect.stringContaining("has passed"),
    });
    await expect(set({})).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(set({ cron: "0 9 * * *", at: "2026-09-29T09:00:00Z" })).rejects.toMatchObject({
      code: "VALIDATION",
    });
    await expect(set({ cron: "*/15 * * * *" })).resolves.toMatchObject({ scope: "society" });
    await expect(set({ at: "2026-09-28T10:05:00+02:00" })).rejects.toMatchObject({
      code: "VALIDATION",
    });
    await expect(set({ at: "2026-09-28T12:05:00+02:00" })).resolves.toMatchObject({
      schedule: { at: "2026-09-28T10:05:00.000Z" },
    });
  });

  it("pauses, resumes afresh, reschedules, and ends a cron, recording how its turns end", async () => {
    const { board } = await society();
    const cron = await board.createCron(
      { ...ENG, scope: "demo" },
      { title: "Hourly", note: "Check.", cron: "0 * * * *" },
    );
    clock = new Date("2026-09-28T11:00:00.000Z");
    expect((await board.updateCron(ENG, { cron_id: cron.id, paused: true })).paused).toEqual({
      at: "2026-09-28T11:00:00.000Z",
      by: "eng-1",
    });
    clock = new Date("2026-09-28T13:30:00.000Z");
    const resumed = await board.updateCron(ENG, { cron_id: cron.id, paused: false });
    expect(resumed.paused).toBeUndefined();
    expect(resumed.since).toBe("2026-09-28T13:30:00.000Z");
    const zoned = await board.updateCron(ENG, { cron_id: cron.id, timezone: "Europe/Berlin" });
    expect(zoned.schedule).toEqual({ cron: "0 * * * *", timezone: "Europe/Berlin" });
    await expect(board.updateCron(ENG, { cron_id: cron.id })).rejects.toMatchObject({
      code: "VALIDATION",
    });

    // Each turn a fire started records how it ended; failures count until one completes.
    await board.cronFired(cron.id, "2026-09-28T14:00:00.000Z");
    const run = async (exitReason: "completed" | "error" | "stopped") => {
      const turn = await board.beginTurn({
        ...turnIn(undefined, clock.toISOString()),
        crons: [cron.id],
      });
      await board.finishTurn({ ...turn, endedAt: clock.toISOString(), exitReason });
      return board.readCron(cron.id);
    };
    expect((await run("error")).failures).toBe(1);
    expect(await run("stopped")).toMatchObject({ failures: 1, lastRun: { outcome: "stopped" } });
    expect((await run("error")).failures).toBe(2);
    expect(await run("completed")).toMatchObject({
      failures: 0,
      lastRun: { outcome: "completed" },
      lastFiredAt: "2026-09-28T14:00:00.000Z",
    });

    const removed = await board.removeCron(USER, { cron_id: cron.id, reason: "done" });
    expect(removed.ended).toEqual({ at: "2026-09-28T13:30:00.000Z", by: "user", reason: "done" });
    await expect(board.updateCron(ENG, { cron_id: cron.id, paused: true })).rejects.toMatchObject({
      code: "INVALID_STATE",
    });

    // A one-time cron ends once it fires.
    const once = await board.createCron(ENG, {
      title: "Once",
      note: "Look again.",
      at: "2026-09-28T15:00:00Z",
    });
    const fired = await board.cronFired(once.id, "2026-09-28T15:00:00.000Z");
    expect(fired?.ended).toMatchObject({ by: "board", reason: "fired once, as set" });
    // An ended cron does not fire again, though the scheduler read it before it ended.
    expect(await board.cronFired(once.id, "2026-09-28T15:00:01.000Z")).toBeNull();
  });

  it("marks a cron's failed fire caught up by a completed turn shown it, and that failure alone", async () => {
    const { board } = await society();
    const cron = await board.createCron(
      { ...ENG, scope: "demo" },
      { title: "Hourly", note: "Check.", cron: "0 * * * *" },
    );
    const fire = async () => {
      const turn = await board.beginTurn({
        ...turnIn(undefined, clock.toISOString()),
        crons: [cron.id],
      });
      await board.finishTurn({ ...turn, endedAt: clock.toISOString(), exitReason: "error" });
      return turn.id ?? "";
    };
    const shown = async (turnId: string, exitReason: TurnExitReason) => {
      const turn = await board.beginTurn({
        ...turnIn(undefined, clock.toISOString()),
        cronFailures: [{ cron: cron.id, turnId }],
      });
      await board.finishTurn({ ...turn, endedAt: clock.toISOString(), exitReason });
      return { id: turn.id, cron: await board.readCron(cron.id) };
    };
    const first = await fire();
    // A turn that failed, timed out, was stopped, or was interrupted saw nothing through.
    for (const exitReason of ["error", "timeout", "stopped", "interrupted"] as const) {
      expect(cronFailure((await shown(first, exitReason)).cron)).not.toBeNull();
    }
    // A later failure is not the one an earlier turn was shown.
    const second = await fire();
    expect(cronFailure((await shown(first, "completed")).cron)).not.toBeNull();
    clock = new Date(clock.getTime() + 60_000);
    const caught = await shown(second, "completed");
    expect(caught.cron).toMatchObject({
      failures: 2,
      lastRun: {
        turnId: second,
        outcome: "failed",
        caughtUp: { turnId: caught.id, at: clock.toISOString() },
      },
    });
    expect(cronStoppedAt(caught.cron)).toBeNull();
    // The next fire's run replaces it whole.
    await fire();
    expect((await board.readCron(cron.id)).lastRun?.caughtUp).toBeUndefined();
  });

  it("ends a cron with the conversation it fires in", async () => {
    const { board } = await society();
    const topic = await board.openThread(ENG, { channel: "demo/general", title: "Topic" });
    const task = await board.createTask(USER, { project: "demo", title: "Build" });
    const set = (title: string, where: Record<string, string>, as: Actor = ENG) =>
      board.createCron(as, { title, note: "n", cron: "0 9 * * *", ...where });
    const inTopic = await set("topic", { thread_id: topic.id });
    const inTask = await set("task", { thread_id: task.id });
    const inChannel = await set("channel", { project: "demo", channel: "dev" });
    const atHome = await set("home", { project: "demo" });
    const revHome = await set("rev", { project: "demo" }, REV);
    const outside = await set("outside", { project: "society" });

    await board.closeThread(ENG, { thread_id: topic.id, summary: "Settled." });
    await board.updateTask(USER, { task_id: task.id, status: "abandoned" });
    await board.archiveChannel(USER, { channel: "demo/dev", reason: "shipped" });
    await board.leaveProject(USER, { project: "demo", agent: "eng-1" });
    await board.retireAgent(USER, { name: "rev-1", reason: "done" });
    const ended = new Map(
      (await board.listCrons()).map((cron) => [cron.id, cron.ended?.reason ?? null]),
    );
    expect(ended.get(inTopic.id)).toBe("its thread closed");
    expect(ended.get(inTask.id)).toBe("its thread closed: its task was abandoned");
    expect(ended.get(inChannel.id)).toBe("demo/dev was archived");
    expect(ended.get(atHome.id)).toBe("eng-1 left demo");
    expect(ended.get(revHome.id)).toBe("rev-1 was retired");
    expect(ended.get(outside.id)).toBeNull();
  });

  it("sets the society's time zone, the user's alone", async () => {
    const { board } = await society();
    expect((await board.society()).timezone).toBe("UTC");
    await expect(board.setTimezone(ENG, "Asia/Shanghai")).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(board.setTimezone(USER, "Nowhere/City")).rejects.toThrow(/not a time zone/);
    expect((await board.setTimezone(USER, "asia/shanghai")).timezone).toBe("Asia/Shanghai");
    await expect((await Board.open(dir, { now })).society()).resolves.toMatchObject({
      timezone: "Asia/Shanghai",
      channels: ["general", "governance", "asks"],
    });
  });

  it("keeps an image a turn uploads outside the projection, checked again whatever its runner said", async () => {
    const { board } = await society();
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    const turn: Actor = { ...ENG, scope: "demo", thread: "01M4WY483E0XG4Q2ZTHAX3JBZV" };
    const upload = { path: "/tmp/shots/the board [before].png" };
    // Nothing reads files on a board without runners, and only a turn says where to read them.
    await expect(board.uploadImage(turn, upload)).rejects.toMatchObject({ code: "NOT_FOUND" });
    const asked: Array<{ actor: Actor; file: string }> = [];
    let bytes: Uint8Array = png;
    board.readImagesWith((actor, file) => {
      asked.push({ actor, file });
      return Promise.resolve(bytes);
    });
    await expect(board.uploadImage(ENG, upload)).rejects.toMatchObject({
      code: "INVALID_STATE",
      message: expect.stringContaining("only a turn can call it"),
    });
    await expect(board.uploadImage(turn, { path: "/tmp/shots/board\0.png" })).rejects.toThrow(
      "a path with no NUL character",
    );
    await expect(board.uploadImage(USER, upload)).rejects.toMatchObject({ code: "INVALID_STATE" });
    expect(asked).toEqual([]);

    const uploaded = await board.uploadImage(turn, upload);
    expect(asked).toEqual([{ actor: turn, file: upload.path }]);
    expect(uploaded).toEqual({
      id: expect.stringMatching(/^[0-9A-HJKMNP-TV-Z]{26}$/),
      type: "png",
      size: png.length,
      markdown: `![the board before.png](image:${uploaded.id})`,
    });
    expect(await board.readImage(uploaded.id)).toEqual({ type: "png", bytes: png });
    // Beside the event log, never in the projection every runner mirrors.
    expect(await readdir(path.join(dir, "images"))).toEqual([uploaded.id]);
    expect(
      Object.keys(await board.boardManifest()).filter((file) => file.includes(uploaded.id)),
    ).toEqual([]);
    const event = (await board.readEvents(null)).find((each) => each.type === "image.uploaded");
    expect(event).toMatchObject({
      actor: "eng-1",
      payload: { id: uploaded.id, type: "png", size: png.length },
    });

    // The board takes no runner's word for what an image is.
    bytes = Buffer.from("<svg><script>alert(1)</script></svg>");
    await expect(board.uploadImage(turn, upload)).rejects.toMatchObject({
      code: "VALIDATION",
      message: expect.stringContaining("is not a PNG, JPEG, GIF, or WebP image"),
    });
    bytes = pngOfSize(IMAGE_LIMIT_BYTES + 1);
    await expect(board.uploadImage(turn, upload)).rejects.toMatchObject({
      code: "VALIDATION",
      message: expect.stringContaining(`is ${IMAGE_LIMIT_BYTES + 1} bytes, over the 8388608`),
    });
    bytes = pngOfSize(IMAGE_LIMIT_BYTES);
    const largest = await board.uploadImage(turn, upload);
    expect(Buffer.from((await board.readImage(largest.id)).bytes).equals(bytes)).toBe(true);
    // A runner's refusal reaches the citizen as it was given.
    board.readImagesWith(() =>
      Promise.reject(new BoardError("FORBIDDEN", "/etc/passwd is outside your worktree")),
    );
    await expect(board.uploadImage(turn, { path: "/etc/passwd" })).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "/etc/passwd is outside your worktree",
    });
    expect((await readdir(path.join(dir, "images"))).toSorted()).toEqual([uploaded.id, largest.id]);

    await expect(board.readImage("01M4WY483E0XG4Q2ZTHAX3JBZW")).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    // A file in the images folder that is no image, as one put there by hand, is not served.
    await writeFile(path.join(dir, "images", "01M4WY483E0XG4Q2ZTHAX3JBZW"), "<svg/>");
    await expect(board.readImage("01M4WY483E0XG4Q2ZTHAX3JBZW")).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "image 01M4WY483E0XG4Q2ZTHAX3JBZW is not an image the board shows",
    });
    board.readImagesWith(() => Promise.resolve(png));
    await board.setRoleCharter(USER, {
      name: "engineer",
      purpose: "Builds.",
      verbs: ["post_message"],
    });
    await expect(board.uploadImage(turn, upload)).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "role engineer may not upload_image",
    });
  });

  it("keeps an image the user posts as its bytes, under the checks a turn's upload meets", async () => {
    const { board } = await society();
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    // A citizen uploads from its turn's machine, never as bytes, in a turn or not.
    const turn: Actor = { ...ENG, scope: "demo", thread: "01M4WY483E0XG4Q2ZTHAX3JBZV" };
    for (const actor of [ENG, turn]) {
      await expect(board.postImage(actor, png, "shot.png")).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
    }

    // Brackets, backslashes, line breaks, and backticks would break the markdown, so they go.
    const named = await board.postImage(USER, png, "the `board` [before].png");
    expect(named).toEqual({
      id: expect.stringMatching(/^[0-9A-HJKMNP-TV-Z]{26}$/),
      type: "png",
      size: png.length,
      markdown: `![the board before.png](image:${named.id})`,
    });
    expect(await board.readImage(named.id)).toEqual({ type: "png", bytes: png });
    expect(await readdir(path.join(dir, "images"))).toEqual([named.id]);
    expect((await board.readEvents(null)).filter((each) => each.type === "image.uploaded")).toEqual(
      [
        expect.objectContaining({
          actor: "user",
          payload: { id: named.id, type: "png", size: png.length },
        }),
      ],
    );
    // With no file name, the description is the user's to write.
    const unnamed = await board.postImage(USER, png);
    expect(unnamed.markdown).toBe(`![](image:${unnamed.id})`);

    await expect(
      board.postImage(USER, Buffer.from("<svg><script>alert(1)</script></svg>"), "shape.svg"),
    ).rejects.toMatchObject({
      code: "VALIDATION",
      message: "shape.svg is not a PNG, JPEG, GIF, or WebP image by its first bytes",
    });
    await expect(board.postImage(USER, new Uint8Array())).rejects.toMatchObject({
      code: "VALIDATION",
      message: "the image is not a PNG, JPEG, GIF, or WebP image by its first bytes",
    });
    const over = pngOfSize(IMAGE_LIMIT_BYTES + 1);
    await expect(board.postImage(USER, over, "big.png")).rejects.toMatchObject({
      code: "VALIDATION",
      message: `big.png is ${IMAGE_LIMIT_BYTES + 1} bytes, over the 8388608 an image may be`,
    });
    await expect(board.postImage(USER, png, "x".repeat(1025))).rejects.toThrow(/1024/);
    expect((await readdir(path.join(dir, "images"))).toSorted()).toEqual(
      [named.id, unnamed.id].toSorted(),
    );
    const most = pngOfSize(IMAGE_LIMIT_BYTES);
    const largest = await board.postImage(USER, most, "big.png");
    expect(Buffer.from((await board.readImage(largest.id)).bytes).equals(most)).toBe(true);
  });

  it("keeps an image without its metadata, posted by the user or uploaded by a turn alike, and refuses one that doesn't read to its end", async () => {
    const { board } = await society();
    const turn: Actor = { ...ENG, scope: "demo", thread: "01M4WY483E0XG4Q2ZTHAX3JBZV" };
    let bytes: Uint8Array = PIXEL;
    board.readImagesWith(() => Promise.resolve(bytes));
    const named = { postImage: "shot", uploadImage: "/tmp/shots/shot" };
    const keep = (via: "postImage" | "uploadImage", image: Uint8Array) => {
      bytes = image;
      return via === "postImage"
        ? board.postImage(USER, image, named.postImage)
        : board.uploadImage(turn, { path: named.uploadImage });
    };
    // The table BoardKit's stripper runs, which the app runs before it posts.
    expect(IMAGE_CASES.length).toBeGreaterThan(40);
    const outcomes: object[] = [];
    const expected: object[] = [];
    const kept: number[] = [];
    for (const each of IMAGE_CASES) {
      for (const via of ["postImage", "uploadImage"] as const) {
        const what = `${each.name}, through ${via}`;
        try {
          const { type, size, id } = await keep(via, each.image);
          const served = (await board.readImage(id)).bytes;
          outcomes.push({ what, type, size, bytes: Buffer.from(served).toString("hex") });
        } catch (error) {
          outcomes.push(
            error instanceof BoardError
              ? { what, code: error.code, message: error.message }
              : { what, thrown: error },
          );
        }
        expected.push(keptOrRefused(each, what, named[via]));
        if (each.kept !== null) {
          kept.push(each.kept.length);
        }
      }
    }
    expect(outcomes).toEqual(expected);
    // What the event log says of each is what was kept.
    expect(
      (await board.readEvents(null, 1_000))
        .filter((event) => event.type === "image.uploaded")
        .map((event) => event.payload["size"]),
    ).toEqual(kept);

    // A refusal names the image as the caller did, and says what to do.
    const cutShort = IMAGE_CASES.find((each) => each.name === "a JPEG cut at byte 12 of 170");
    await expect(board.postImage(USER, cutShort?.image ?? PIXEL, "photo.jpg")).rejects.toThrow(
      "photo.jpg does not read to its end as a JPEG, so its metadata cannot be told from its picture; save it again and send that copy",
    );
    bytes = cutShort?.image ?? PIXEL;
    await expect(board.uploadImage(turn, { path: "/tmp/shots/photo.jpg" })).rejects.toThrow(
      "/tmp/shots/photo.jpg does not read to its end as a JPEG",
    );
  });

  it("holds what it keeps to the limit too, which an orientation written smaller than the board's outgrows", async () => {
    const { board } = await society();
    // A TIFF header and a directory that overlaps it, turning the picture in 18 bytes, where the
    // board's own block of the orientation alone takes 26.
    const turned = pngChunk("eXIf", Buffer.from("4d4d002a0000000601120003000000010006", "hex"));
    const over = pngOfSize(IMAGE_LIMIT_BYTES, turned);
    await expect(board.postImage(USER, over, "turned.png")).rejects.toMatchObject({
      code: "VALIDATION",
      message: `turned.png is ${IMAGE_LIMIT_BYTES + 8} bytes without its metadata, over the 8388608 an image may be`,
    });
    const most = await board.postImage(
      USER,
      pngOfSize(IMAGE_LIMIT_BYTES - 8, turned),
      "turned.png",
    );
    expect(most.size).toBe(IMAGE_LIMIT_BYTES);
    expect((await board.readImage(most.id)).bytes).toHaveLength(IMAGE_LIMIT_BYTES);
  });

  it("hands an image it keeps to the calling turn's runner, by its id or its image: address", async () => {
    const { board } = await society();
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    const posted = await board.postImage(USER, png, "board.png");
    const turn: Actor = { ...ENG, scope: "demo", thread: "01M4WY483E0XG4Q2ZTHAX3JBZV" };
    const read = { image_id: `image:${posted.id}` };
    // Nothing writes files on a board without runners.
    await expect(board.invoke(turn, "read_image", read)).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "this board has no runners to write an image to",
    });
    const handed: Array<{ actor: Actor; id: string; type: string; bytes: Uint8Array }> = [];
    board.openImagesWith((actor, image) => {
      handed.push({ actor, ...image });
      return Promise.resolve(`/tmp/stellaris-images-1/${image.id}.png`);
    });

    // Only a turn has a machine to write the file on, whoever asks.
    for (const actor of [ENG, USER]) {
      await expect(board.invoke(actor, "read_image", read)).rejects.toMatchObject({
        code: "INVALID_STATE",
        message:
          "read_image writes the image on the machine a turn runs on, so only a turn can call it",
      });
    }
    await expect(
      board.invoke(turn, "read_image", { image_id: "01M4WY483E0XG4Q2ZTHAX3JBZW" }),
    ).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "image 01M4WY483E0XG4Q2ZTHAX3JBZW not found",
    });
    for (const image_id of ["../images/x", `img:${posted.id}`, `${posted.id}.png`, ""]) {
      await expect(board.invoke(turn, "read_image", { image_id })).rejects.toThrow(
        "expected an image's id or image:<id>",
      );
    }
    expect(handed).toEqual([]);

    for (const image_id of [`image:${posted.id}`, posted.id]) {
      expect(await board.invoke(turn, "read_image", { image_id })).toEqual({
        id: posted.id,
        type: "png",
        size: png.length,
        path: `/tmp/stellaris-images-1/${posted.id}.png`,
      });
    }
    expect(handed).toEqual([
      { actor: turn, id: posted.id, type: "png", bytes: png },
      { actor: turn, id: posted.id, type: "png", bytes: png },
    ]);
    // A runner's refusal reaches the citizen as it was given.
    board.openImagesWith(() =>
      Promise.reject(
        new BoardError(
          "INVALID_STATE",
          "runner pod, where the turn runs, cannot open images yet; upgrade it",
        ),
      ),
    );
    await expect(board.invoke(turn, "read_image", read)).rejects.toMatchObject({
      code: "INVALID_STATE",
      message: "runner pod, where the turn runs, cannot open images yet; upgrade it",
    });
    await board.setRoleCharter(USER, {
      name: "engineer",
      purpose: "Builds.",
      verbs: ["post_message", "upload_image"],
    });
    await expect(board.invoke(turn, "read_image", read)).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "role engineer may not read_image",
    });
  });

  it("grants read_image once, on open, to every role that may upload_image", async () => {
    const { board } = await Board.init(dir, { name: "older society" }, { now });
    await board.setRoleCharter(USER, {
      name: "engineer",
      purpose: "Builds.",
      verbs: ["post_message", "upload_image"],
    });
    await board.setRoleCharter(USER, { name: "watcher", purpose: "Watches.", verbs: ["search"] });

    const opened = await Board.open(dir, { now });
    expect((await opened.readRole("engineer")).verbs).toEqual([
      "post_message",
      "upload_image",
      "read_image",
    ]);
    expect((await opened.readRole("watcher")).verbs).toEqual(["search"]);
    expect((await opened.readRole("steward")).verbs).toContain("read_image");
    expect(
      (await opened.readEvents(null)).filter(
        (each) => each.type === "role.added" && each.payload["verbsAdded"] !== undefined,
      ),
    ).toEqual([
      expect.objectContaining({
        actor: "user",
        payload: expect.objectContaining({ name: "engineer", verbsAdded: ["read_image"] }),
      }),
    ]);
    // Once: a role that later goes without it keeps its choice.
    await opened.setRoleCharter(USER, {
      name: "engineer",
      purpose: "Builds.",
      verbs: ["post_message", "upload_image"],
    });
    const reopened = await Board.open(dir, { now });
    expect((await reopened.readRole("engineer")).verbs).toEqual(["post_message", "upload_image"]);
  });
});
