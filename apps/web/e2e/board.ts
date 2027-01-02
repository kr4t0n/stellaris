import { readFileSync } from "node:fs";
import { crc32, deflateSync } from "node:zlib";
import type { Page, Route } from "@playwright/test";

export const TOKEN = "stl_e2e_fixture";
export const SKILL_PROPOSAL = "01M3PY56V68VFS0EG5ER4B9AMD";
export const ARCHIVE_PROPOSAL = "01M3PY56V68VFS0EG5ER4B9AME";

const CREATED = "2026-09-29T09:00:00.000Z";

function member(
  name: string,
  charter: string,
  memberships: string[] = [],
  model: string | null = null,
  runner: string | null = "pod",
  effort: string | null = null,
  cli = "claude",
) {
  return {
    name,
    role: charter,
    cli,
    ...(model === null ? {} : { model }),
    ...(effort === null ? {} : { effort }),
    // The board reports the model a citizen's last turn ran only while it is on that turn's CLI.
    ...(cli === "claude" ? { lastModel: "claude-opus-5-5" } : {}),
    ...(runner === null ? {} : { homeRunner: runner }),
    status: "active",
    resident: false,
    skills: [],
    memberships,
    subscriptions: [],
    claimsHeld: 0,
    tasksDone: 0,
    createdAt: CREATED,
    profile: "",
  };
}

function role(name: string, wakeTriggers: string[], resident = false) {
  return {
    name,
    purpose: `The ${name}.`,
    verbs: ["post_message", "propose", "approve"],
    wakeTriggers,
    maxReplicas: 1,
    backlogThreshold: 3,
    resident,
    societyScope: true,
    reflects: true,
  };
}

function channel(name: string) {
  return { ref: name, project: null, name, messages: 0, lastMessageId: null, lastAt: null };
}

function json(route: Route, body: unknown, status = 200): Promise<void> {
  return route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
}

/** How a link loses an answer the board sent: a reset, or a gateway's 502. */
type Loss = "reset" | "502";

/** Answers a write the fake stored, or loses the answer as `lost` says. */
function answerOrLose(route: Route, stored: unknown, lost: Loss | undefined): Promise<void> {
  if (lost === "502") {
    return route.fulfill({ status: 502, contentType: "text/plain", body: "Bad Gateway" });
  }
  if (lost === "reset") {
    return route.abort("connectionreset");
  }
  return json(route, stored);
}

interface Proposal {
  id: string;
  kind: string;
  proposedBy: string;
  status: string;
  createdAt: string;
  charter: Record<string, unknown>;
  body: string;
  decidedBy?: string;
  decidedAt?: string;
  reason?: string;
  provisionedAt?: string;
  provision?: Record<string, unknown>;
  skillFiles?: Record<string, unknown>;
}

export interface Write {
  readonly path: string;
  readonly body: Record<string, unknown>;
}

export const STAGE_TASK = "01M3Q2AAAAAAAAAAAAAAAAAAA1";

const PROJECT = {
  slug: "lab",
  name: "Lab",
  repo: null,
  defaultBranch: "main",
  channels: ["general"],
  members: ["desk"],
  approvers: [],
  requiredCapabilities: [],
  createdAt: CREATED,
  onDone: "none",
  runner: "laptop",
};

/** A project archived after its work moved to lab, with the one post it kept. */
const ARCHIVED_PROJECT = {
  ...PROJECT,
  slug: "iphone",
  name: "iPhone study",
  members: [],
  archived: { at: CREATED, by: "user", reason: "merged into lab" },
};

const ARCHIVED_POST = {
  id: "01M3Q2GGGGGGGGGGGGGGGGGGG1",
  author: "ada",
  channel: "iphone/general",
  ts: CREATED,
  mentions: [],
  body: "The findings are on task/01M3Q2AAAAAAAAAAAAAAAAAAA9.",
};

/** One post in lab's general, a minute after the task's thread opened there. */
function labPost(minute: number, author: string, body: string, notice?: unknown) {
  return {
    id: `01M3Q2MMMMMMMMMMMMMMMMMM${String(minute).padStart(2, "0")}`,
    author,
    channel: "lab/general",
    ts: new Date(Date.parse(CREATED) + minute * 60_000).toISOString(),
    mentions: [],
    body,
    ...(notice === undefined ? {} : { notice }),
  };
}

/** Twelve topics open in the society's governance, listed only with `unread`. */
const GOVERNANCE_TOPICS = Array.from({ length: 12 }, (_, at) => ({
  id: `01M3Q2PPPPPPPPPPPPPPPPPP${String(at + 1).padStart(2, "0")}`,
  channel: "governance",
  title: `Topic ${at + 1}`,
  state: "open",
  openedBy: "desk",
  openedAt: CREATED,
  body: "",
  messages: 0,
  lastMessageId: null,
}));

/** The society's general's one post, listed only with `unread`. */
const SOCIETY_POST = {
  id: "01M3Q2NNNNNNNNNNNNNNNNNNN1",
  author: "desk",
  channel: "general",
  ts: CREATED,
  mentions: [],
  body: "The runners restart at noon.",
};

const EXPERIMENTS = { kind: "knowledge", topic: "experiments", project: "lab" };

/** lab's general: talk, and the notes knowledge verbs posted. */
const LAB_GENERAL = [
  labPost(1, "ada", "Seeds are fixed at 42 from now on."),
  labPost(2, "ada", "Knowledge written: experiments. It is under knowledge/experiments.md.", {
    ...EXPERIMENTS,
    action: "written",
  }),
  labPost(3, "ref", "Knowledge updated: experiments. It is under knowledge/experiments.md.", {
    ...EXPERIMENTS,
    action: "updated",
  }),
  labPost(4, "ada", "Knowledge updated: experiments. It is under knowledge/experiments.md.", {
    ...EXPERIMENTS,
    action: "updated",
  }),
  labPost(5, "ref", "Thanks, the harness reads it."),
  labPost(
    6,
    "ref",
    "Knowledge removed: old-harness. It is no longer under knowledge/old-harness.md.",
    {
      kind: "knowledge",
      action: "removed",
      topic: "old-harness",
      project: "lab",
    },
  ),
];

/** desk asks to archive lab, whose sign-off stage is still in play. */
const ARCHIVE = {
  id: ARCHIVE_PROPOSAL,
  kind: "archive",
  proposedBy: "desk",
  status: "proposed",
  createdAt: CREATED,
  charter: { project: "lab", reason: "its work moves to a phones project" },
  body: "Its work moves to a phones project.",
};

const ARCHIVE_PITCH = {
  id: "01M3Q2GGGGGGGGGGGGGGGGGGG2",
  author: "desk",
  channel: "governance",
  thread: ARCHIVE_PROPOSAL,
  ts: CREATED,
  mentions: [],
  body: `Proposal ${ARCHIVE_PROPOSAL}: archive of project lab: its work moves to a phones project.`,
};

const ARCHIVE_THREAD = {
  id: ARCHIVE_PROPOSAL,
  channel: "governance",
  title: "archive proposal: archive of project lab",
  subject: { kind: "proposal", id: ARCHIVE_PROPOSAL },
  state: "open",
  openedBy: "desk",
  openedAt: CREATED,
  body: "",
};

/** A stage as the fake board keeps it. */
interface FakeStage {
  readonly id: string;
  readonly name: string;
  readonly role?: string;
  readonly agent?: string;
  readonly gate: boolean;
  readonly holders: readonly string[];
  readonly completedBy?: string;
  readonly completedAt?: string;
}

const TASK_STAGES: readonly FakeStage[] = [
  {
    id: "s1",
    name: "Survey",
    role: "researcher",
    gate: false,
    holders: ["ada"],
    completedBy: "ada",
    completedAt: CREATED,
  },
  { id: "s2", name: "Sign off", agent: "user", gate: true, holders: [] },
];

/** A study whose gated sign-off stage names the user, landing through its pull request. */
const TASK = {
  id: STAGE_TASK,
  project: "lab",
  title: "Compare shortest-path algorithms",
  status: "open",
  createdBy: "desk",
  createdAt: CREATED,
  updatedAt: CREATED,
  blockedBy: [],
  requiredCapabilities: [],
  stages: TASK_STAGES,
  stage: "s2",
  stageSince: CREATED,
  stageSeq: 2,
  onDone: "ghpr",
  pullRequest: {
    url: "https://github.com/acme/lab/pull/7",
    number: 7,
    subject: "feat: compare shortest-path algorithms",
    body: "Tabulates twelve methods.\n\nCo-Authored-By: ada <ada@x>",
    linkedBy: "ada",
    linkedAt: CREATED,
  },
  completing: false,
  body: "Survey the field and tabulate the methods.",
};

type FakeTask = Omit<typeof TASK, "pullRequest"> & { pullRequest?: (typeof TASK)["pullRequest"] };

/** The study before its author linked the pull request it lands through. */
function unlinkedTask(): FakeTask {
  const { pullRequest: _linked, ...task } = TASK;
  return task;
}

/**
 * The same, with a check that names the user before Sign off, waiting on the user now: a gate, or
 * with `gate` false a stage the user does.
 */
function earlyApprovalTask(gate = true): FakeTask {
  const check: FakeStage = { id: "s3", name: "Check", agent: "user", gate, holders: [] };
  return {
    ...unlinkedTask(),
    stages: [...TASK_STAGES.slice(0, 1), check, ...TASK_STAGES.slice(1)],
    stage: "s3",
  };
}

/** The task's thread, opened with it, where ada's handover of the survey stage landed. */
const TASK_THREAD = {
  id: STAGE_TASK,
  channel: "lab/general",
  title: TASK.title,
  subject: { kind: "task", id: STAGE_TASK },
  state: "open",
  openedBy: "desk",
  openedAt: CREATED,
  body: "",
};

const HANDOVER = {
  id: "01M3Q2AAAAAAAAAAAAAAAAAAB1",
  author: "ada",
  channel: "lab/general",
  thread: STAGE_TASK,
  step: { action: "advanced", stage: "s1", to: "s2" },
  ts: CREATED,
  mentions: [],
  body: `Survey done: twelve methods in SURVEY.md, with sources. The write-up is [report.md](/home/tiger/runner-data/worktrees/ada/.tasks/${STAGE_TASK}/docs/report.md); my scratch notes are in [notes](/tmp/ada-notes.md). The [table's citation](/home/tiger/runner-data/worktrees/ada/.tasks/${STAGE_TASK}/docs/report.md:7) points at the numbers.`,
};

/** A second study, its sign-off waiting on the user too, which `linked` lists in lab. */
export const LINKED_TASK = "01M3Q2AAAAAAAAAAAAAAAAAAA2";
const LINKED = { ...TASK, id: LINKED_TASK, title: "Profile the shortest-path solvers" };
const LINKED_THREAD = {
  ...TASK_THREAD,
  id: LINKED_TASK,
  title: LINKED.title,
  subject: { kind: "task", id: LINKED_TASK },
};

/** A post in each study's thread that names the other, whose link opens it in the same view. */
const TO_LINKED = {
  id: "01M3Q2AAAAAAAAAAAAAAAAAAC1",
  author: "ada",
  channel: "lab/general",
  thread: STAGE_TASK,
  ts: CREATED,
  mentions: [],
  body: `The profile is task ${LINKED_TASK}.`,
};
const TO_STUDY = {
  ...TO_LINKED,
  id: "01M3Q2AAAAAAAAAAAAAAAAAAC2",
  thread: LINKED_TASK,
  body: `It profiles what task ${STAGE_TASK} compared.`,
};

/** An image ada uploaded to the board, and an id that names none. */
export const UPLOADED_IMAGE = "01M3Q2RRRRRRRRRRRRRRRRRRR1";
export const MISSING_IMAGE = "01M3Q2RRRRRRRRRRRRRRRRRRR2";
/** The id the board gives the user's images, each one the next of these. */
export const POSTED_IMAGES = [
  "01M3Q2RRRRRRRRRRRRRRRRRRS1",
  "01M3Q2RRRRRRRRRRRRRRRRRRS2",
  "01M3Q2RRRRRRRRRRRRRRRRRRS3",
];

export const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** A PNG chunk: its length, its type, its data, and the checksum of type and data. */
export function pngChunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

/** A PNG of the given size, a gradient under a grid, so it reads as a picture once enlarged. */
export function png(width: number, height: number): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  // Eight bits a channel, truecolor, the standard compression, filter, and no interlace.
  header.set([8, 2, 0, 0, 0], 8);
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (width * 3 + 1);
    for (let x = 0; x < width; x++) {
      const grid = x % 100 < 2 || y % 100 < 2;
      rows.set(
        grid ? [70, 80, 110] : [20 + (x * 60) / width, 30 + (y * 60) / height, 60],
        row + 1 + x * 3,
      );
    }
  }
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(rows)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/** The sizes of the screenshot ada uploaded, a window's, and of the one on the web, a phone's. */
export const SCREENSHOT_SIZE = { width: 1600, height: 1000 };
export const PHONE_SIZE = { width: 600, height: 1400 };
export const PHONE_URL = "https://images.example.test/survey-phone.png";

/**
 * ada's screenshots in the task's thread, with `uploads`: one the board has, one it does not, and
 * one on the web.
 */
const SCREENSHOTS = {
  id: "01M3Q2AAAAAAAAAAAAAAAAAAB2",
  author: "ada",
  channel: "lab/general",
  thread: STAGE_TASK,
  ts: CREATED,
  mentions: [],
  body: `The survey page before the change: ![The survey page, before](image:${UPLOADED_IMAGE})\n\nAnd after: ![The survey page, after](image:${MISSING_IMAGE})\n\nOn a phone: ![The survey page on a phone](${PHONE_URL})`,
};

/** Where the web images of ada's other post live: a vector with no size of its own, and nothing. */
export const VECTOR_URL = "https://images.example.test/shape.svg";
export const BROKEN_URL = "https://images.example.test/gone.png";
export const BADGE_TARGET = "https://ci.example.test/runs";

/**
 * ada's other images in the task's thread, with `uploads`: one inside a link, as a README's badge
 * is, a vector, one that fails to load, one with no description, and two inside links to a
 * proposal and to a file on the task's branch.
 */
const IMAGE_EDGES = {
  id: "01M3Q2AAAAAAAAAAAAAAAAAAB3",
  author: "ada",
  channel: "lab/general",
  thread: STAGE_TASK,
  ts: CREATED,
  mentions: [],
  body: `Badge: [![The badge](${PHONE_URL})](${BADGE_TARGET})\n\nVector: ![The vector picture](${VECTOR_URL})\n\nBroken: ![The broken picture](${BROKEN_URL})\n\nUnnamed: ![](${PHONE_URL})\n\nOn the board: [![The proposal's mark](${VECTOR_URL})](/proposal/${SKILL_PROPOSAL}) and [![The report's mark](${VECTOR_URL})](/home/tiger/runner-data/worktrees/ada/.tasks/${STAGE_TASK}/docs/report.md)`,
};

/** The same screenshot in lab's general, with `uploads`. */
const CHANNEL_SCREENSHOT = labPost(
  7,
  "ada",
  `The survey page as it ships: ![The survey page in lab](image:${UPLOADED_IMAGE})`,
);

/** The branch's newest commit, as the task's runner reports it with every read. */
const TASK_COMMIT = { id: "4f2a9c1d0e8b7a6f5e4d3c2b1a0f9e8d7c6b5a49", at: CREATED, author: "ada" };

const PLOT_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function taskFile(path: string, content: string, commit = TASK_COMMIT) {
  const bytes = Buffer.from(content, path.endsWith(".png") ? "base64" : "utf8");
  return {
    kind: "file",
    path,
    commit,
    size: bytes.length,
    content: bytes.toString("base64"),
  };
}

/** What the survey's branch changed since it left main, as the task's runner lists it. */
const TASK_CHANGES = {
  head: TASK_COMMIT,
  total: 4,
  files: [
    { path: "docs/plot.png", status: "added", added: null, removed: null },
    {
      path: "docs/report.md",
      status: "added",
      added: 7,
      removed: 0,
      lastChange: { author: "ada", at: CREATED },
    },
    {
      path: "draft.md",
      status: "deleted",
      added: 0,
      removed: 4,
      lastChange: { author: "ref", at: CREATED },
    },
    {
      path: "results.csv",
      status: "modified",
      added: 2,
      removed: 1,
      lastChange: { author: "ada", at: CREATED },
    },
  ],
};

/** What the survey's branch did to each file it changed, as the task's runner reads it. */
const TASK_DIFFS: Readonly<Record<string, unknown>> = {
  "docs/plot.png": {
    head: TASK_COMMIT,
    path: "docs/plot.png",
    status: "added",
    patch: null,
    truncated: false,
  },
  "docs/report.md": {
    head: TASK_COMMIT,
    path: "docs/report.md",
    status: "added",
    patch:
      "@@ -0,0 +1,7 @@\n+# Shortest paths\n+\n+Dijkstra wins on sparse graphs.\n+\n+![Runtime by graph size](plot.png)\n+\n+The raw numbers are in [the table](../results.csv).",
    truncated: false,
  },
  "draft.md": {
    head: TASK_COMMIT,
    path: "draft.md",
    status: "deleted",
    patch: "@@ -1,4 +0,0 @@\n-# Draft\n-\n-Bellman-Ford first.\n-Then the rest.",
    truncated: false,
  },
  "results.csv": {
    head: TASK_COMMIT,
    path: "results.csv",
    status: "modified",
    patch: '@@ -1,2 +1,3 @@\n method,runtime\n-Dijkstra,1.4\n+Dijkstra,1.2\n+"A*, tuned",0.9',
    truncated: false,
  },
};

/** What the survey's turns left on its branch: a report with a figure, and the table it cites. */
const TASK_FILES: Readonly<Record<string, unknown>> = {
  "": {
    kind: "dir",
    path: "",
    commit: TASK_COMMIT,
    entries: [
      { name: "results.csv", kind: "file", size: 44 },
      { name: "docs", kind: "dir", size: null },
    ],
  },
  docs: {
    kind: "dir",
    path: "docs",
    commit: TASK_COMMIT,
    entries: [
      { name: "report.md", kind: "file", size: 140 },
      { name: "plot.png", kind: "file", size: 70 },
    ],
  },
  "docs/report.md": taskFile(
    "docs/report.md",
    "# Shortest paths\n\nDijkstra wins on sparse graphs.\n\n![Runtime by graph size](plot.png)\n\nThe raw numbers are in [the table](../results.csv).\n",
  ),
  "docs/plot.png": taskFile("docs/plot.png", PLOT_PNG),
  "docs/run.log": taskFile("docs/run.log", "first line\nsecond line\nthird line\n"),
  "results.csv": taskFile("results.csv", 'method,runtime\nDijkstra,1.2\n"A*, tuned",0.9\n'),
};

/** lab's default branch as the clone on its runner has it, before the survey lands. */
const LAB_COMMIT = { id: "9b1d3e7a5c4f2e1d0c9b8a7f6e5d4c3b2a1f0e9d", at: CREATED, author: "ref" };
const LAB_README = "# Lab\n\nHow each run is set up is in [the methods](docs/methods.md).\n";
const LAB_METHODS = "# Methods\n\nSeeds are fixed; [the list](../seeds.csv) has each one.\n";
const LAB_SEEDS = "seed,model\n42,small\n";
const LAB_PILOT = "# Pilot\n\nThe first runs, before seeds were fixed.\n";

const LAB_ROOT = [
  { name: "seeds.csv", kind: "file", size: LAB_SEEDS.length },
  { name: "README.md", kind: "file", size: LAB_README.length },
  { name: "docs", kind: "dir", size: null },
];

const LAB_FILES: Readonly<Record<string, unknown>> = {
  "": { kind: "dir", path: "", commit: LAB_COMMIT, entries: LAB_ROOT },
  docs: {
    kind: "dir",
    path: "docs",
    commit: LAB_COMMIT,
    entries: [
      { name: "methods.md", kind: "file", size: LAB_METHODS.length },
      { name: "archive", kind: "dir", size: null },
    ],
  },
  "docs/archive": {
    kind: "dir",
    path: "docs/archive",
    commit: LAB_COMMIT,
    entries: [{ name: "pilot.md", kind: "file", size: LAB_PILOT.length }],
  },
  "README.md": taskFile("README.md", LAB_README, LAB_COMMIT),
  "docs/methods.md": taskFile("docs/methods.md", LAB_METHODS, LAB_COMMIT),
  "docs/archive/pilot.md": taskFile("docs/archive/pilot.md", LAB_PILOT, LAB_COMMIT),
  "seeds.csv": taskFile("seeds.csv", LAB_SEEDS, LAB_COMMIT),
};

/** A branch the project may name as its default instead, whose docs hold another file. */
const LAB_NEXT_COMMIT = { ...LAB_COMMIT, id: "5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f" };
const LAB_NEXT_FILES: Readonly<Record<string, unknown>> = {
  "": { kind: "dir", path: "", commit: LAB_NEXT_COMMIT, entries: LAB_ROOT },
  docs: {
    kind: "dir",
    path: "docs",
    commit: LAB_NEXT_COMMIT,
    entries: [{ name: "plan.md", kind: "file", size: 8 }],
  },
};

/** desk's one finished turn, as the event log pairs its start and end. */
const DESK_TURN_ID = "01M3Q2DDDDDDDDDDDDDDDDDDD2";

const DESK_TURN = {
  id: "01M3Q2DDDDDDDDDDDDDDDDDDD1",
  turnId: DESK_TURN_ID,
  ts: "2026-09-29T09:03:00.000Z",
  outcome: "completed",
  project: "lab",
  trigger: "user_post",
  exitReason: "completed",
  costUsd: 0.25,
  usage: {
    inputTokens: 18,
    outputTokens: 1_540,
    cacheReadTokens: 146_048,
    cacheWriteTokens: 5_295,
  },
  model: "claude-opus-5-5",
  summary: "Routed the survey request to ada and filed the task.",
  error: null,
  startedAt: "2026-09-29T09:00:00.000Z",
  toolCalls: 4,
};

/**
 * A later turn of desk's whose report, two paragraphs as long as a busy turn's, runs many lines past
 * the two a closed row shows.
 */
const DESK_LONG_TURN = {
  ...DESK_TURN,
  id: "01M3Q2DDDDDDDDDDDDDDDDDDF1",
  turnId: "01M3Q2DDDDDDDDDDDDDDDDDDF2",
  ts: "2026-09-29T10:12:00.000Z",
  startedAt: "2026-09-29T10:00:00.000Z",
  toolCalls: 31,
  summary:
    "Fixed the solver's tie-breaking so equal-cost paths come back in a stable order, with a test that failed before the fix on all three city graphs, and opened the pull request against dev with the timings of each graph before and after in its description. " +
    "The suite passes locally in 4 minutes at a load of 2; CI is green on the head commit.\n\n" +
    "Left open: the largest graph still takes 41 s to load from its CSV, most of it in parsing, which is a change of its own; the review may ask for the old order behind a flag, which the description offers. Nothing waits on the user yet.",
};

/**
 * The task ren's heartbeats woke it for, a thread whose title is as long as three in four of a
 * real board's task titles.
 */
const BENCH_TASK = "01M3Q2AAAAAAAAAAAAAAAAAAT1";
const BENCH_THREAD = {
  id: BENCH_TASK,
  channel: "lab/general",
  title: "Benchmark the shortest-path solvers on three city road graphs again",
  subject: { kind: "task", id: BENCH_TASK },
  state: "open",
  openedBy: "desk",
  openedAt: CREATED,
  body: "",
};

/**
 * ren's heartbeat turns, newest last: one from before the board kept what a heartbeat woke for,
 * then one for the stage it held in the task's thread and one, failed, for a stage there it could
 * take, where the scheduler runs both.
 */
const REN_TURNS = [
  {
    id: "01M3Q2DDDDDDDDDDDDDDDDDDE1",
    turnId: "01M3Q2DDDDDDDDDDDDDDDDDDE2",
    ts: "2026-09-29T08:02:00.000Z",
    outcome: "completed",
    project: "lab",
    trigger: "heartbeat",
    exitReason: "completed",
    costUsd: 0,
    model: "claude-opus-5-5",
    summary: "Nothing new in lab.",
    error: null,
    startedAt: "2026-09-29T08:00:00.000Z",
    toolCalls: 2,
  },
  {
    ...DESK_TURN,
    id: "01M3Q2DDDDDDDDDDDDDDDDDDE3",
    turnId: "01M3Q2DDDDDDDDDDDDDDDDDDE4",
    ts: "2026-09-29T09:03:00.000Z",
    thread: BENCH_TASK,
    trigger: "heartbeat",
    heartbeat: "held",
    summary: "The benchmark is still running; nothing to do yet.",
  },
  {
    id: "01M3Q2DDDDDDDDDDDDDDDDDDE5",
    turnId: "01M3Q2DDDDDDDDDDDDDDDDDDE6",
    ts: "2026-09-29T09:31:00.000Z",
    outcome: "failed",
    project: "lab",
    thread: BENCH_TASK,
    trigger: "heartbeat",
    heartbeat: "waiting",
    exitReason: "error",
    costUsd: 0,
    model: "claude-opus-5-5",
    summary: null,
    error: "The runner went away.",
    startedAt: "2026-09-29T09:30:00.000Z",
    toolCalls: 0,
  },
];

/** The steps desk's turn kept: what it said, a command that failed, and a board verb. */
const DESK_TRANSCRIPT = [
  {
    ts: "2026-09-29T09:00:00.000Z",
    event: { type: "turn_started", agent: "desk", session: "s-1", runner: "server" },
  },
  { ts: "2026-09-29T09:00:05.000Z", event: { type: "text", delta: "Looking at the request." } },
  {
    ts: "2026-09-29T09:00:06.000Z",
    event: { type: "tool_call", name: "Bash", input: { command: "ls lab/bench" } },
  },
  {
    ts: "2026-09-29T09:00:07.000Z",
    event: {
      type: "tool_result",
      name: "Bash",
      ok: false,
      output: "ls: cannot access 'lab/bench': No such file or directory",
    },
  },
  {
    ts: "2026-09-29T09:01:00.000Z",
    event: {
      type: "tool_call",
      name: "mcp__board__create_task",
      input: { project: "lab", title: "Survey" },
    },
  },
  {
    ts: "2026-09-29T09:01:01.000Z",
    event: {
      type: "tool_result",
      name: "mcp__board__create_task",
      ok: true,
      output: '{"id":"01M3Q2AAAAAAAAAAAAAAAAAAA1"}',
    },
  },
  {
    ts: "2026-09-29T09:03:00.000Z",
    event: {
      type: "turn_completed",
      usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
      costUsd: 0.25,
      status: {
        summary: "Routed the survey request to ada and filed the task.",
        claimsHeld: [],
        blockedOn: [],
        needsUserDecision: false,
        memoryUpdated: false,
      },
      exitReason: "completed",
    },
  },
];

const DESK_TURN_COMMIT = "a".repeat(40);
const DESK_HOME_COMMIT = "b".repeat(40);

/** desk's home history: what its turn changed, after the board created the home. */
const DESK_HISTORY = {
  changes: [
    {
      commit: DESK_TURN_COMMIT,
      at: "2026-09-29T09:03:01.000Z",
      kind: "turn",
      author: "desk",
      turnId: DESK_TURN_ID,
      subject: `turn ${DESK_TURN_ID}`,
      files: [
        { path: "memory/core.md", status: "modified", added: 1, removed: 0 },
        { path: "skills/routing/SKILL.md", status: "added", added: 4, removed: 0 },
      ],
    },
    {
      commit: DESK_HOME_COMMIT,
      at: "2026-09-29T08:00:00.000Z",
      kind: "board",
      author: "stellaris-board",
      subject: "home: created by the board",
      files: [{ path: "memory/core.md", status: "added", added: 1, removed: 0 }],
    },
  ],
  more: false,
};

const DESK_TURN_CHANGE = [
  {
    path: "memory/core.md",
    status: "modified",
    patch: "@@ -1 +1,3 @@\n # Core memory\n+\n+- The user writes names plainly.",
    truncated: false,
  },
  {
    path: "skills/routing/SKILL.md",
    status: "added",
    patch:
      "@@ -0,0 +1,4 @@\n+---\n+name: routing\n+description: Send a post to who can act on it.\n+---",
    truncated: false,
  },
];

const LAB_TOPIC = {
  topic: "experiments",
  project: "lab",
  revision: 3,
  updatedBy: "ada",
  updatedAt: CREATED,
  body: `Every run fixes its seed at 42.\n\nThe harness lives in \`bench/\`.\n\nTask ${STAGE_TASK} settled the seed; its branch is task/${STAGE_TASK}.`,
};

const SOCIETY_TOPIC = {
  topic: "code-comments",
  project: null,
  revision: 1,
  updatedBy: "stew",
  updatedAt: CREATED,
  body: "Comment only what the code cannot say.",
};

/** A skill promoted to the society, which opens from the society's overview and is removed from its pane. */
const SOCIETY_SKILL = {
  name: "uv-setup",
  summary: "Set up a uv project with locked dependencies",
  scope: "society",
  path: "/data/society/skills/uv-setup/SKILL.md",
};

/** The society skill's folder as it is published: its SKILL.md, a reference, and a script. */
const SOCIETY_SKILL_FILES = [
  {
    path: "SKILL.md",
    size: 140,
    executable: false,
    text: "---\nname: uv-setup\ndescription: Set up a uv project with locked dependencies\n---\n\n# uv setup\n\nRun scripts/check.sh before the first commit.\n",
    truncated: false,
  },
  {
    path: "references/flags.md",
    size: 18,
    executable: false,
    text: "# Flags\n\n--locked\n",
    truncated: false,
  },
  {
    path: "scripts/check.sh",
    size: 27,
    executable: true,
    text: "#!/bin/sh\nuv sync --locked\n",
    truncated: false,
  },
];

/**
 * The operations log: a runner reconnect, which informs, a role gap, which wakes the steward, and
 * an idle member's repeat, which only logs.
 */
const SIGNALS = [
  {
    id: "01M3Q2FFFFFFFFFFFFFFFFFFF1",
    ts: CREATED,
    signal: {
      kind: "runner",
      key: "runner:server",
      summary: "runner server is connected with claude, codex",
      value: 1,
    },
  },
  {
    id: "01M3Q2FFFFFFFFFFFFFFFFFFF2",
    ts: CREATED,
    signal: {
      kind: "role_gap",
      key: "role_gap:lab:referee",
      summary: "a stage in lab waits on the referee role, which nobody fills",
      value: 1,
      project: "lab",
      role: "referee",
    },
  },
  {
    id: "01M3Q2FFFFFFFFFFFFFFFFFFF3",
    ts: CREATED,
    signal: {
      kind: "idle_member",
      key: "idle_member:ada",
      summary: "ada (researcher) has not completed a turn for 4d",
      value: 4 * 24 * 3_600_000,
      agent: "ada",
      role: "researcher",
      wakes: false,
    },
  },
];

/** ada asks the user in the task's thread; the board lists it until the user answers there. */
const ASK = {
  id: "01M3Q2BBBBBBBBBBBBBBBBBBB1",
  author: "ada",
  channel: "lab/general",
  thread: STAGE_TASK,
  ts: CREATED,
  mentions: ["user"],
  body: "@user should the survey cover the 2025 results too?",
};

/** A skill proposal's folder as the board took it: its SKILL.md and a script beside it. */
const SKILL_FILES = [
  {
    path: "SKILL.md",
    size: 96,
    executable: false,
    text: "---\nname: refereed-research\ndescription: Plan a research task.\n---\n\n# Refereed research\n\nRun scripts/plan.sh first.\n",
    truncated: false,
  },
  {
    path: "scripts/plan.sh",
    size: 31,
    executable: true,
    text: "#!/bin/sh\necho stages: work review\n",
    truncated: false,
  },
];

/** The skill proposal's pitch, which opened its thread in governance. */
const PITCH = {
  id: "01M3Q2CCCCCCCCCCCCCCCCCCC1",
  author: "stew",
  channel: "governance",
  thread: SKILL_PROPOSAL,
  ts: CREATED,
  mentions: [],
  body: `Proposal ${SKILL_PROPOSAL}: skill refereed-research.\n\nThe plan has run on four tasks. It follows ada's message ${HANDOVER.id}.`,
};

export const ANSWERED_ASK = "01M3Q2HHHHHHHHHHHHHHHHHHH1";
export const CLOSED_ASK = "01M3Q2HHHHHHHHHHHHHHHHHHH0";

interface AskFixture {
  thread: Record<string, unknown>;
  messages: Array<Record<string, unknown>>;
}

function askMessage(id: string, thread: string, author: string, body: string) {
  return { id, author, channel: "asks", thread, ts: CREATED, mentions: [], body };
}

/** Two asks the user made: one desk answered and nobody has read yet, one desk closed. */
function askFixtures(): Map<string, AskFixture> {
  return new Map([
    [
      CLOSED_ASK,
      {
        thread: {
          id: CLOSED_ASK,
          channel: "asks",
          title: "Merge the phone projects",
          state: "closed",
          openedBy: "user",
          openedAt: CREATED,
          closedBy: "desk",
          closedAt: CREATED,
          body: "Filed the merge as a task in lab and proposed archiving iphone.",
        },
        messages: [
          askMessage("01M3Q2JJJJJJJJJJJJJJJJJJJ0", CLOSED_ASK, "user", "Merge the phone projects."),
          askMessage("01M3Q2JJJJJJJJJJJJJJJJJJJ1", CLOSED_ASK, "desk", "Filed it in lab."),
        ],
      },
    ],
    [
      ANSWERED_ASK,
      {
        thread: {
          id: ANSWERED_ASK,
          channel: "asks",
          title: "Who reviews the survey?",
          state: "open",
          openedBy: "user",
          openedAt: CREATED,
          body: "",
        },
        messages: [
          askMessage("01M3Q2JJJJJJJJJJJJJJJJJJJ2", ANSWERED_ASK, "user", "Who reviews the survey?"),
          askMessage("01M3Q2JJJJJJJJJJJJJJJJJJJ3", ANSWERED_ASK, "desk", "ada reviews it."),
        ],
      },
    ],
  ]);
}

/**
 * Each citizen's tokens over a window: desk's one counted turn in the last day, as its Turns tab
 * lists it; over the week two more of its turns without a count, and stew's two with none; over
 * the whole log a second counted turn of each, and in a crowded society hal's two.
 */
function tokens(window: string, crowded: boolean) {
  const counted = DESK_TURN.usage;
  const more = {
    inputTokens: 2_000,
    outputTokens: 40_000,
    cacheReadTokens: 7_200_000,
    cacheWriteTokens: 0,
  };
  const sum = (a: typeof counted, b: typeof counted) => ({
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
  });
  const citizens =
    window === "24h"
      ? [{ agent: "desk", turns: 1, withUsage: 1, usage: counted }]
      : window === "7d"
        ? [
            { agent: "desk", turns: 3, withUsage: 1, usage: counted },
            { agent: "stew", turns: 2, withUsage: 0, usage: null },
          ]
        : [
            { agent: "desk", turns: 4, withUsage: 2, usage: sum(counted, more) },
            { agent: "stew", turns: 3, withUsage: 1, usage: more },
            // hal writes more than the others, so its out count is the widest.
            ...(crowded
              ? [
                  {
                    agent: "hal",
                    turns: 2,
                    withUsage: 2,
                    usage: {
                      inputTokens: 10_000,
                      outputTokens: 1_500_000,
                      cacheReadTokens: 940_000,
                      cacheWriteTokens: 0,
                    },
                  },
                ]
              : []),
          ];
  return {
    window,
    since:
      window === "all"
        ? null
        : window === "7d"
          ? "2026-09-22T09:05:00.000Z"
          : "2026-09-28T09:05:00.000Z",
    until: "2026-09-29T09:05:00.000Z",
    citizens,
  };
}

/** ada's two counted turns, before it retired. */
const RETIRED_TOKENS = {
  agent: "ada",
  turns: 2,
  withUsage: 2,
  usage: { inputTokens: 40, outputTokens: 900, cacheReadTokens: 88_000, cacheWriteTokens: 0 },
};

/** A week of metrics, or more decisions over the whole log, so the window switch shows. */
function metrics(window: string) {
  return {
    window,
    since: window === "all" ? null : "2026-09-22T09:00:00.000Z",
    until: "2026-09-29T09:00:00.000Z",
    idle: {
      turns: 12,
      idle: 3,
      unknown: 1,
      byTrigger: [
        { trigger: "heartbeat", heartbeat: "held", turns: 3, idle: 3 },
        { trigger: "stage", turns: 8, idle: 0 },
        { trigger: "heartbeat", turns: 1, idle: 0 },
      ],
      byAgent: [
        { agent: "stew", role: "steward", turns: 4, idle: 3 },
        { agent: "desk", role: "concierge", turns: 8, idle: 0 },
      ],
    },
    sentBack: {
      finished: 2,
      sendBacks: 1,
      tasksSentBack: 1,
      byStage: [{ project: "lab", stage: "Sign off", count: 1 }],
      bySender: [{ agent: "user", count: 1 }],
    },
    messages: {
      finished: 2,
      messages: 9,
      byProject: [{ project: "lab", finished: 2, messages: 9 }],
      busiest: [{ taskId: STAGE_TASK, title: TASK.title, project: "lab", messages: 6 }],
    },
    latency: {
      mentions: 3,
      unanswered: 1,
      medianMs: 30_000,
      slowestMs: 95_000,
      byAgent: [{ agent: "desk", mentions: 3, medianMs: 30_000, slowestMs: 95_000 }],
    },
    decisions: {
      total: window === "all" ? 5 : 2,
      byDay: [
        { day: "2026-09-29", proposals: 1, answers: 1, stages: 0 },
        ...(window === "all" ? [{ day: "2026-09-20", proposals: 2, answers: 0, stages: 1 }] : []),
      ],
    },
    blocked: [
      {
        taskId: STAGE_TASK,
        title: TASK.title,
        project: "lab",
        summary: "needs gpu and no connected runner offers it",
        firstAt: CREATED,
        lastAt: CREATED,
        holds: true,
      },
    ],
  };
}

export interface FakeBoard {
  /** Every write the interface sent, in order. */
  readonly writes: Write[];
  /** Makes the next decision fail as the board would, with this reason. */
  refuseNext(message: string): void;
  /** Puts this many citizens in a turn at lab, and this many turns in the queue. */
  setWorking(running: number, queued?: number): void;
  /**
   * Stores the next post but loses its answer, as a link would: reset (the default), or answered by
   * a gateway's 502.
   */
  loseNextPostAnswer(how?: Loss): void;
  /** Opens the next thread but loses the answer, as `loseNextPostAnswer` does a post's. */
  loseNextOpenAnswer(how?: Loss): void;
  /** The posts stored with this body, in the task's thread or an ask's. */
  stored(body: string): number;
  /** The threads opened with this title. */
  opened(title: string): number;
  /** Gives a runner's record, studio's unless named, this board sync, as its runner reported it, or none. */
  setSync(sync: Record<string, unknown> | null, runner?: "pod" | "studio"): void;
  /** Gives pod these capabilities and these projects living on it, as a busy runner has. */
  setPodHoldings(capabilities: readonly string[], projects: readonly string[]): void;
}

/** The citizens `setWorking` puts in turns, in order. */
const WORKERS = ["ada", "bo", "cy", "di", "eve", "fay", "gus", "hal", "ivo", "jo"];

/** desk's crons: a morning digest at home, a check in the task's thread whose turns keep failing, and stew's, ended. */
export const DIGEST_CRON = "01M3Q2CRNAAAAAAAAAAAAAAAA1";
export const FAILING_CRON = "01M3Q2CRNAAAAAAAAAAAAAAAA2";
const ENDED_CRON = "01M3Q2CRNAAAAAAAAAAAAAAAA3";

function cronFixtures(): Array<Record<string, unknown>> {
  return [
    {
      id: DIGEST_CRON,
      title: "Morning digest",
      agent: "desk",
      scope: "society",
      schedule: { cron: "0 9 * * 1-5" },
      createdBy: "user",
      createdAt: CREATED,
      since: CREATED,
      lastFiredAt: "2026-10-09T09:00:00.000Z",
      lastRun: { turnId: DESK_TURN_ID, at: "2026-10-09T09:01:00.000Z", outcome: "completed" },
      failures: 0,
      note: "Summarize what changed overnight in **general**, once cron 01M3Q2CRNAAAAAAAAAAAAAAAA2 has run.",
    },
    {
      id: FAILING_CRON,
      title: "Check the build",
      agent: "desk",
      scope: "lab",
      thread: STAGE_TASK,
      schedule: { cron: "0 * * * *", timezone: "Europe/Berlin" },
      createdBy: "desk",
      createdAt: CREATED,
      since: CREATED,
      failures: 3,
      note: "Run the build and say what broke.",
    },
    {
      id: ENDED_CRON,
      title: "Watch the backlog",
      agent: "stew",
      scope: "society",
      schedule: { at: "2026-10-01T09:00:00.000Z" },
      createdBy: "stew",
      createdAt: CREATED,
      since: CREATED,
      failures: 0,
      ended: { at: "2026-10-01T09:00:00.000Z", by: "board", reason: "fired once, as set" },
      note: "Look at the backlog once more.",
    },
  ];
}

/** A time this many minutes from now, or ago when negative, for quota reports. */
function minutesFromNow(minutes: number): string {
  return new Date(Date.now() + minutes * 60_000).toISOString();
}

/**
 * Claude's quota as a turn reported it: 5-hour and 7-day windows, used this much, and the weekly
 * window of one model, which the CLI names.
 */
function claudeQuota(observedAgo: number, fiveHour: number, limited = false) {
  const observedAt = minutesFromNow(-observedAgo);
  return {
    observedAt,
    source: "turn",
    status: limited ? "limited" : "allowed",
    limitedUntil: limited ? minutesFromNow(40) : null,
    limitedBy: limited ? "five_hour" : null,
    plan: "max",
    windows: [
      {
        key: "five_hour",
        minutes: 300,
        usedPercent: fiveHour,
        resetsAt: minutesFromNow(limited ? 40 : 290),
        observedAt,
      },
      {
        key: "seven_day",
        minutes: 10_080,
        usedPercent: 12,
        resetsAt: minutesFromNow(8_620),
        observedAt,
      },
      {
        key: "model:Fable",
        label: "Fable",
        minutes: 10_080,
        usedPercent: 9,
        resetsAt: minutesFromNow(8_620),
        observedAt,
      },
    ],
    credits: null,
    extraUsage: null,
  };
}

/** Codex's quota as a read gave it: one weekly window, the plan, and credits. */
function codexQuota(observedAgo: number) {
  const observedAt = minutesFromNow(-observedAgo);
  return {
    observedAt,
    source: "read",
    status: "allowed",
    limitedUntil: null,
    limitedBy: null,
    plan: "pro",
    windows: [
      {
        key: "primary",
        minutes: 10_080,
        usedPercent: 2,
        resetsAt: minutesFromNow(9_670),
        observedAt,
      },
    ],
    credits: { hasCredits: true, unlimited: false, balance: "1250.5" },
    extraUsage: null,
  };
}

/**
 * Antigravity's quota as a read gave it, in the shapes of one login's read on 2026-11-26: its
 * Gemini pool in use, and its third-party pool spent for two hours, which warns for the login as a
 * whole while only that pool's models are refused.
 */
function antigravityQuota(observedAgo: number) {
  const observedAt = minutesFromNow(-observedAgo);
  const spentUntil = minutesFromNow(120);
  const window = (
    key: string,
    label: string,
    minutes: number,
    usedPercent: number,
    resetsAt: string,
  ) => ({ key, label, minutes, usedPercent, resetsAt, observedAt });
  return {
    observedAt,
    source: "read",
    status: "warning",
    limitedUntil: null,
    limitedBy: null,
    plan: null,
    windows: [
      window("gemini-weekly", "Gemini Models", 10_080, 12, minutesFromNow(8_620)),
      window("gemini-5h", "Gemini Models", 300, 30, minutesFromNow(200)),
      window("3p-weekly", "Claude and GPT models", 10_080, 50, minutesFromNow(8_620)),
      window("3p-5h", "Claude and GPT models", 300, 100, spentUntil),
    ],
    credits: null,
    extraUsage: null,
    pools: [
      {
        key: "gemini",
        label: "Gemini Models",
        limited: false,
        limitedUntil: null,
        limitedBy: null,
        observedAt,
      },
      {
        key: "3p",
        label: "Claude and GPT models",
        limited: true,
        limitedUntil: spentUntil,
        limitedBy: "3p-5h",
        observedAt,
      },
    ],
  };
}

/** A runner on a machine called studio asking to join, which `enrolling` puts on the board. */
export const ENROLLING_CODE = "BCDF-GHJK";

/** The turn desk is in at the society with `inFlight`, which its runner can steer and stop. */
export const DESK_TURN_IN_FLIGHT = "01M3Q2TTTTTTTTTTTTTTTTTTT1";

/** The models Claude Code lists on the pod runner, where desk's turns run. */
const CLAUDE_MODELS = [
  {
    id: "opus",
    name: "Opus 5.5",
    description: "For complex work.",
    isDefault: true,
    efforts: [
      { id: "high", description: "Deep reasoning" },
      { id: "max", description: "Maximum effort" },
    ],
    defaultEffort: "high",
  },
  {
    id: "sonnet",
    name: "Sonnet 5",
    description: "Efficient for routine tasks.",
    efforts: [{ id: "high", description: "Deep reasoning" }],
    defaultEffort: "high",
  },
];

const CODEX_MODELS = [
  {
    id: "gpt-5.5",
    name: "GPT-5.5",
    description: "Frontier agentic coding.",
    isDefault: true,
    efforts: [
      { id: "medium", description: "Balanced" },
      { id: "xhigh", description: "Extra high reasoning" },
    ],
    defaultEffort: "medium",
  },
];

interface RecordedModel {
  readonly id: string;
  readonly displayName: string;
  readonly parameters?: readonly {
    readonly id: string;
    readonly values: readonly { readonly value: string }[];
  }[];
  /** The default variant alone. */
  readonly variants: readonly {
    readonly params: readonly { readonly id: string; readonly value: string }[];
  }[];
}

/** The 45 models Grok Build listed for an account, as its adapter's tests have them. */
function grokModels() {
  const file = new URL(
    "../../../packages/adapter-grok/fixtures/models-recorded.json",
    import.meta.url,
  );
  const recorded: readonly RecordedModel[] = JSON.parse(readFileSync(file, "utf8"));
  return recorded.map(({ id, displayName, parameters = [], variants }) => {
    const effort = parameters.find((each) => /^(?:reasoning_)?effort$|^reasoning$/.test(each.id));
    const unset = variants[0]?.params.find((each) => each.id === effort?.id);
    return {
      id,
      name: displayName,
      isDefault: id === "grok-4.7",
      efforts: (effort?.values ?? []).map(({ value }) => ({ id: value })),
      ...(unset === undefined ? {} : { defaultEffort: unset.value }),
    };
  });
}

/**
 * A society of the user, a concierge, and a steward, with one skill proposal waiting on the user.
 * Decisions and the pause switch change the fake's state the way the board would. With `archived`,
 * an archived project sits beside lab and desk asks to archive lab too. With `asks`, the user has
 * asked twice before; a new ask opens a thread in asks, and desk is in a turn on it once posted.
 * With `enrolling`, a runner waits for approval under `ENROLLING_CODE`. With `github`, the board
 * offers GitHub sign-in and the token is octocat's sign-in, and with `signedOut` the browser
 * starts with no token. With `inFlight`,
 * desk is in a turn at the society until the user stops it. The skill proposal is a folder the
 * board took from stew's home, with a script beside its SKILL.md. Each runner's CLIs
 * reported their quotas minutes ago, laptop's Claude with the same numbers as pod's and studio's
 * with its own; with
 * `quotas: "reads"`, pod's Claude numbers are old and its Codex never reported, so opening the
 * runners view reads both, and pod answers Codex's read as a runner from before quota reads; with
 * `quotas: "limited"`, pod's Claude is limited for 40 minutes. With `grok`, pod offers Grok Build
 * too, whose quota no runner can read. With `pooled`, rig, an Antigravity
 * runner, has its third-party pool spent for two hours while its login and its Gemini pool are not,
 * and runs bo, on a Claude model, and cy, on a Gemini one. With `uploads`, ada shows three
 * screenshots in the task's thread, one of them an image the board does not have and one on the
 * web, a post of web images in shapes that stay plain or size themselves, and the screenshot the
 * board has in lab's general.
 */
export async function fakeBoard(
  page: Page,
  options: {
    asked?: boolean;
    archived?: boolean;
    asks?: boolean;
    enrolling?: boolean;
    github?: boolean;
    signedOut?: boolean;
    inFlight?: boolean;
    quotas?: "reads" | "limited";
    grok?: boolean;
    pooled?: boolean;
    /** What rig, with `pooled`, last reported its agy lacked. */
    agyGap?: "missing" | "signed_out";
    uploads?: boolean;
    /** Links no pull request to the study whose sign-off names the user. */
    unlinked?: boolean;
    /** Links none either, and puts a check naming the user before Sign off, current. */
    earlyApproval?: boolean;
    /** The same, with the check a stage the user does rather than a gate. */
    ungated?: boolean;
    /** Lists a second study waiting on the user, and links each study from the other's thread. */
    linked?: boolean;
    /** Adds ada, a researcher retired after two counted turns. */
    retired?: boolean;
    /** Adds ren, a researcher in lab with heartbeat turns, two of them in a task's thread. */
    heartbeats?: boolean;
    /** Gives desk a second turn, whose report runs many lines past the two a closed row shows. */
    longReport?: boolean;
    /**
     * Gives desk a model set apart from the one it reports, an effort, four projects, and turns on
     * two runners named as the chart names its pods, stew one of them, and adds hal, an
     * investigator, on the other, whose counts over all time are the widest out, so rows in the
     * Citizens list run out of room.
     */
    crowded?: boolean;
    /**
     * Lists lab's general with its posts and the society's general with one, so a browser that
     * listed the board before them shows both as unread: lab's with its open thread's count, the
     * society's with none. Opens twelve topics in governance too, a count of two digits.
     */
    unread?: boolean;
    /** Refuses a switch of desk's CLI, as the board does when a runner its turns need lacks it. */
    refuseCli?: boolean;
  } = {},
): Promise<FakeBoard> {
  let inFlight = options.inFlight === true;
  const archived = options.archived === true;
  const unread = options.unread === true;
  const asks = options.asks === true ? askFixtures() : new Map<string, AskFixture>();
  let answering: string | null = null;
  const writes: Write[] = [];
  let refusal: string | null = null;
  const lostAnswers: Loss[] = [];
  const lostOpens: Loss[] = [];
  let paused = false;
  let working: string[] = [];
  let queued: string[] = [];
  const podQuotas: Record<string, unknown> =
    options.quotas === "reads"
      ? { claude: claudeQuota(20, 35) }
      : options.quotas === "limited"
        ? { claude: claudeQuota(3, 100, true), codex: codexQuota(3) }
        : { claude: claudeQuota(3, 35), codex: codexQuota(3) };
  // studio's own login, with numbers of its own, reported as fresh as pod's.
  const studioQuotas: Record<string, unknown> = { claude: claudeQuota(4, 20) };
  // laptop's, taken with pod's, so their resets match to the minute whenever the view asks.
  const laptopQuotas = { claude: claudeQuota(120, 35) };
  const rigQuota = antigravityQuota(3);
  // The user's pauses, by runner: the whole runner's, and each CLI's on it.
  const runnerPauses = new Map<
    string,
    { paused?: { at: string; by: string }; pausedClis: Record<string, { at: string; by: string }> }
  >();
  const pausesOf = (runner: string): Record<string, unknown> => {
    const pauses = runnerPauses.get(runner);
    return {
      ...(pauses?.paused === undefined ? {} : { paused: pauses.paused }),
      ...(pauses === undefined || Object.keys(pauses.pausedClis).length === 0
        ? {}
        : { pausedClis: pauses.pausedClis }),
    };
  };
  // Each runner's name now, by the name it started with; a rename moves its pauses with it.
  const runnerNames = new Map<string, string>();
  const named = (runner: string): string => runnerNames.get(runner) ?? runner;
  // Each runner's board sync, as its runner last reported it; the view reads it while it holds one.
  const syncs = new Map<string, Record<string, unknown>>();
  const syncOf = (runner: string): Record<string, unknown> => {
    const sync = syncs.get(runner);
    return sync === undefined ? {} : { sync };
  };
  // pod's capabilities, and the projects living on it beside lab.
  let podCapabilities: readonly string[] = [];
  let podProjects: Array<Record<string, unknown>> = [];
  const everyRunner = (): Array<Record<string, unknown>> => [
    {
      name: named("pod"),
      os: "linux",
      clis: ["claude", "codex", ...(options.grok === true ? ["grok"] : [])],
      capabilities: podCapabilities,
      version: "0.3.11",
      gitIdentityMissing: ["email"],
      status: "connected",
      quotas: podQuotas,
      ...pausesOf(named("pod")),
      ...syncOf("pod"),
    },
    {
      name: named("studio"),
      os: "darwin",
      clis: ["claude"],
      capabilities: [],
      version: "0.3.11",
      gitIdentityMissing: [],
      cliGaps: {},
      status: "connected",
      quotas: studioQuotas,
      ...pausesOf(named("studio")),
      ...syncOf("studio"),
    },
    {
      name: named("laptop"),
      os: "darwin",
      clis: ["claude"],
      capabilities: ["gpu"],
      version: "0.3.10",
      status: "disconnected",
      quotas: laptopQuotas,
      ...pausesOf(named("laptop")),
    },
    ...(options.pooled === true
      ? [
          {
            name: named("rig"),
            os: "linux",
            clis: ["antigravity"],
            capabilities: [],
            version: "0.3.11",
            gitIdentityMissing: [],
            cliGaps: options.agyGap === undefined ? {} : { antigravity: options.agyGap },
            status: "connected",
            quotas: { antigravity: rigQuota },
            ...pausesOf(named("rig")),
          },
        ]
      : []),
  ];
  // The runners removed, by the name each had then.
  const removedRunners = new Set<string>();
  const runnerRecords = (): Array<Record<string, unknown>> =>
    everyRunner().filter((each) => !removedRunners.has(String(each["name"])));
  const crowded = options.crowded === true;
  const deskProjects = crowded ? ["lab", "atlas", "beacon", "comet"] : ["lab"];
  let deskModel: string | null = crowded ? "opus" : null;
  let deskRunner: string | null = crowded ? "stellaris-runner-0" : "pod";
  let deskEffort: string | null = crowded ? "xhigh" : null;
  let deskCli = "claude";
  // Removing a society topic or skill takes it off the list, as the board does.
  let societyTopics = [SOCIETY_TOPIC];
  let societySkills = [SOCIETY_SKILL];
  // Crons pause, resume, end, and are set as the board would, and the society's zone is the user's.
  const crons = cronFixtures();
  let timezone = "UTC";
  const cronById = (id: unknown) => crons.find((each) => each["id"] === id);
  // Renaming changes the name the board shows, never the slug.
  let lab = crowded ? { ...PROJECT, runner: "stellaris-runner-1" } : PROJECT;
  // Approving its last stage sets the task landing, as the board does for a ghpr task.
  let task: FakeTask =
    options.earlyApproval === true || options.ungated === true
      ? earlyApprovalTask(options.ungated !== true)
      : options.unlinked === true
        ? unlinkedTask()
        : TASK;
  // Channels opened in lab beside its general, and their archives, as the board keeps them.
  const labChannels: Array<{
    name: string;
    archived?: { name: string; at: string; by: string; reason: string };
  }> = [];
  // With `asked`, ada's question waits in the task's thread until the user writes there.
  let waitingAsk = options.asked === true;
  const screenshot =
    options.uploads === true ? png(SCREENSHOT_SIZE.width, SCREENSHOT_SIZE.height) : Buffer.alloc(0);
  const linked = options.linked === true;
  const threadMessages: Array<Record<string, unknown>> = [
    HANDOVER,
    ...(linked ? [TO_LINKED] : []),
    ...(options.uploads === true ? [SCREENSHOTS, IMAGE_EDGES] : []),
    ...(waitingAsk ? [ASK] : []),
  ];
  const proposalMessages: Array<Record<string, unknown>> = [PITCH];
  const proposal: Proposal = {
    id: SKILL_PROPOSAL,
    kind: "skill",
    proposedBy: "stew",
    status: "proposed",
    createdAt: CREATED,
    charter: {
      name: "refereed-research",
      summary: "Plan a research task with a gated referee.",
    },
    skillFiles: {
      commit: "4f1c2d9e8b7a6f5e4d3c2b1a0f9e8d7c6b5a4f3e",
      takenAt: CREATED,
      files: SKILL_FILES.map(({ text: _text, truncated: _cut, ...file }) => file),
    },
    body: "The plan has run on four tasks.",
  };

  const decide = (
    route: Route,
    outcome: "approved" | "rejected",
    body: Record<string, unknown>,
  ) => {
    if (refusal !== null) {
      const message = refusal;
      refusal = null;
      return json(route, { message }, 409);
    }
    const ts = "2026-09-29T10:00:00.000Z";
    const reason = typeof body["reason"] === "string" ? body["reason"] : undefined;
    proposalMessages.push({
      id: "01M3Q2CCCCCCCCCCCCCCCCCCC2",
      author: "user",
      channel: "governance",
      thread: SKILL_PROPOSAL,
      step: { action: outcome },
      ts,
      mentions: [],
      body: `${outcome === "approved" ? "Approved" : "Rejected"}: skill refereed-research.`,
    });
    Object.assign(proposal, {
      status: outcome === "rejected" ? "rejected" : "provisioned",
      decidedBy: "user",
      decidedAt: ts,
      ...(reason === undefined ? {} : { reason }),
      ...(outcome === "approved"
        ? { provisionedAt: ts, provision: { skill: "refereed-research", replaced: false } }
        : {}),
    });
    return json(route, {
      id: "01M3Q1AAAAAAAAAAAAAAAAAAAA",
      proposalId: proposal.id,
      decidedBy: "user",
      outcome,
      ...(reason === undefined ? {} : { reason }),
      ts,
    });
  };

  // The proposal's thread opened with its pitch and closes with its decision.
  const proposalThread = () => ({
    id: SKILL_PROPOSAL,
    channel: "governance",
    title: "skill proposal: refereed-research",
    subject: { kind: "proposal", id: SKILL_PROPOSAL },
    state: proposal.status === "proposed" ? "open" : "closed",
    openedBy: "stew",
    openedAt: CREATED,
    body: "",
  });

  let enrolling = options.enrolling === true;
  const enrollment = {
    userCode: ENROLLING_CODE,
    hostname: "Studio.local",
    os: "darwin",
    clis: ["claude"],
    capabilities: ["gpu"],
    version: "0.1.0",
    requestedAt: CREATED,
    expiresAt: "2099-01-01T00:00:00.000Z",
  };

  if (options.signedOut !== true) {
    await page.addInitScript((token) => localStorage.setItem("stellaris.token", token), TOKEN);
  }
  await page.route("**/auth/config", (route) => json(route, { github: options.github === true }));
  await page.route("https://avatars.githubusercontent.com/**", (route) =>
    route.fulfill({ contentType: "image/png", body: Buffer.from(PLOT_PNG, "base64") }),
  );
  if (options.uploads === true) {
    const phone = png(PHONE_SIZE.width, PHONE_SIZE.height);
    await page.route(PHONE_URL, (route) =>
      route.fulfill({ contentType: "image/png", body: phone }),
    );
    await page.route(VECTOR_URL, (route) =>
      route.fulfill({
        contentType: "image/svg+xml",
        body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 20"><rect width="40" height="20" fill="teal"/></svg>',
      }),
    );
    await page.route(BROKEN_URL, (route) => route.fulfill({ status: 404, body: "" }));
  }
  // Images the user posted from a composer, by id; the fake keeps PNGs alone, which the tests post.
  const userImages = new Map<string, Buffer>();
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const { pathname, searchParams } = new URL(request.url());
    if (request.method() === "POST" && pathname === "/api/images") {
      const bytes = request.postDataBuffer() ?? Buffer.alloc(0);
      const name = searchParams.get("name") ?? "";
      writes.push({ path: pathname, body: { name, size: bytes.length } });
      if (!bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
        return json(
          route,
          {
            error: "VALIDATION",
            message: `${name} is not a PNG, JPEG, GIF, or WebP image by its first bytes`,
          },
          400,
        );
      }
      const id = POSTED_IMAGES[userImages.size] ?? "";
      userImages.set(id, bytes);
      return json(route, {
        id,
        type: "png",
        size: bytes.length,
        markdown: `![${name}](image:${id})`,
      });
    }
    if (request.method() !== "GET") {
      const body: Record<string, unknown> = request.postDataJSON() ?? {};
      writes.push({ path: pathname, body });
      // A rename, refused as the board refuses one: to a name taken, or while desk is in a turn on
      // pod, where it runs.
      const rename = /^\/api\/runners\/([^/]+)\/name$/.exec(pathname);
      if (rename !== null) {
        const from = decodeURIComponent(rename[1] ?? "");
        const to = typeof body["name"] === "string" ? body["name"] : "";
        const records = runnerRecords();
        const original = ["pod", "studio", "laptop"].find((each) => named(each) === from);
        if (original === undefined) {
          return json(route, { error: "NOT_FOUND", message: `runner ${from} not found` }, 404);
        }
        if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(to)) {
          return json(
            route,
            {
              error: "VALIDATION",
              message: `${JSON.stringify(to)} is no runner name: a name is 1 to 32 lowercase letters, digits, or hyphens, starting with a letter or digit`,
            },
            400,
          );
        }
        if (records.some((each) => each["name"] === to)) {
          return json(
            route,
            { error: "ALREADY_EXISTS", message: `runner ${to} already exists` },
            409,
          );
        }
        if (original === "pod" && inFlight) {
          return json(
            route,
            {
              error: "INVALID_STATE",
              message: `runner ${from} cannot be renamed while 1 turn(s) run or start there; pause it, and rename it once that ends`,
            },
            409,
          );
        }
        runnerNames.set(original, to);
        const pauses = runnerPauses.get(from);
        if (pauses !== undefined) {
          runnerPauses.delete(from);
          runnerPauses.set(to, pauses);
        }
        const projects = lab.runner === from ? [lab.slug] : [];
        if (lab.runner === from) {
          lab = { ...lab, runner: to };
        }
        const agents = deskRunner === from ? ["desk"] : [];
        if (deskRunner === from) {
          deskRunner = to;
        }
        return json(route, {
          runner: runnerRecords().find((each) => each["name"] === to),
          projects,
          agents,
          sessions: projects.length + agents.length,
        });
      }
      // A removal, refused as the hub and then the board refuse one: while the runner is connected
      // and not paused, while desk is in a turn on pod, or while lab lives there.
      const removal =
        request.method() === "DELETE" ? /^\/api\/runners\/([^/]+)$/.exec(pathname) : null;
      if (removal !== null) {
        const name = decodeURIComponent(removal[1] ?? "");
        const record = runnerRecords().find((each) => each["name"] === name);
        if (record === undefined) {
          return json(route, { error: "NOT_FOUND", message: `runner ${name} not found` }, 404);
        }
        const refuse = (message: string) => json(route, { error: "INVALID_STATE", message }, 409);
        const turns = name === named("pod") && inFlight;
        if (record["status"] === "connected" && record["paused"] === undefined) {
          return refuse(
            `runner ${name} cannot be removed while it is connected and not paused${turns ? " and 1 turn(s) run or start there; pause it, and remove it once that ends" : "; pause it first"}`,
          );
        }
        if (turns) {
          return refuse(
            `runner ${name} cannot be removed while 1 turn(s) run or start there; pause it, and remove it once that ends`,
          );
        }
        if (lab.runner === name) {
          return refuse(
            `runner ${name} cannot be removed while lab lives there; move it to another runner first`,
          );
        }
        removedRunners.add(name);
        runnerPauses.delete(name);
        const projects = archived && ARCHIVED_PROJECT.runner === name ? ["iphone"] : [];
        const agents = deskRunner === name ? ["desk"] : [];
        if (deskRunner === name) {
          deskRunner = null;
        }
        return json(route, { name, projects, agents, sessions: agents.length });
      }
      const pause = /^\/api\/runners\/([^/]+)\/(pause|resume)(?:\/([^/]+))?$/.exec(pathname);
      if (pause !== null) {
        const [, runner = "", verb, cli] = pause;
        const pauses = runnerPauses.get(runner) ?? { pausedClis: {} };
        const now = { at: new Date().toISOString(), by: "user" };
        if (cli === undefined && verb === "pause") {
          pauses.paused ??= now;
        } else if (cli === undefined) {
          delete pauses.paused;
        } else if (verb === "pause") {
          pauses.pausedClis[cli] ??= now;
        } else {
          delete pauses.pausedClis[cli];
        }
        runnerPauses.set(runner, pauses);
        return json(
          route,
          runnerRecords().find((each) => each["name"] === runner),
        );
      }
      switch (pathname) {
        case "/api/runners/pod/quota/claude":
          podQuotas["claude"] = { ...claudeQuota(0, 41), source: "read" };
          return json(route, podQuotas["claude"]);
        case "/api/runners/studio/quota/claude":
          studioQuotas["claude"] = { ...claudeQuota(0, 20), source: "read" };
          return json(route, studioQuotas["claude"]);
        case "/api/runners/pod/quota/codex":
          if (options.quotas === "reads") {
            return json(
              route,
              { error: "INVALID_STATE", message: "runner pod cannot read quotas yet; upgrade it" },
              409,
            );
          }
          podQuotas["codex"] = codexQuota(0);
          return json(route, podQuotas["codex"]);
        case "/api/verbs/approve":
          return decide(route, "approved", body);
        case "/api/verbs/reject":
          return decide(route, "rejected", body);
        case "/api/agents/desk/cli":
          if (options.refuseCli === true) {
            return json(
              route,
              {
                error: "INVALID_STATE",
                message:
                  "desk cannot switch to codex: its work outside projects runs on runner pod, which offers only claude",
              },
              409,
            );
          }
          deskCli = typeof body["cli"] === "string" ? body["cli"] : deskCli;
          deskModel = typeof body["model"] === "string" ? body["model"] : null;
          deskEffort = typeof body["effort"] === "string" ? body["effort"] : null;
          return json(
            route,
            member("desk", "concierge", deskProjects, deskModel, deskRunner, deskEffort, deskCli),
          );
        case "/api/agents/desk/model":
          deskModel = typeof body["model"] === "string" ? body["model"] : null;
          return json(
            route,
            member("desk", "concierge", deskProjects, deskModel, deskRunner, deskEffort, deskCli),
          );
        case "/api/verbs/advance_task":
          task = {
            ...task,
            stages: task.stages.map((stage) =>
              stage.id === task.stage
                ? { ...stage, holders: ["user"], completedBy: "user", completedAt: CREATED }
                : stage,
            ),
            completing: true,
          };
          return json(route, task);
        case "/api/verbs/configure_project":
          lab = {
            ...lab,
            ...(typeof body["name"] === "string" ? { name: body["name"] } : {}),
            ...(typeof body["default_branch"] === "string"
              ? { defaultBranch: body["default_branch"] }
              : {}),
          };
          return json(route, lab);
        case "/api/verbs/create_channel": {
          if (refusal !== null) {
            const message = refusal;
            refusal = null;
            return json(route, { message }, 409);
          }
          labChannels.push({ name: String(body["name"]) });
          return json(route, `lab/${String(body["name"])}`);
        }
        case "/api/verbs/archive_channel": {
          const name = String(body["channel"]).slice("lab/".length);
          const ended = {
            name,
            at: "2026-10-09T10:00:00.000Z",
            by: "user",
            reason: String(body["reason"]),
          };
          labChannels.splice(
            labChannels.findIndex((each) => each.name === name),
            1,
            { name, archived: ended },
          );
          return json(route, ended);
        }
        case "/api/verbs/create_cron": {
          const { cron, timezone: zone, at, project, ...rest } = body;
          const created = {
            ...rest,
            id: `01M3Q2CRNBBBBBBBBBBBBBBBB${crons.length}`,
            scope: project ?? "society",
            schedule:
              typeof at === "string"
                ? { at }
                : { cron, ...(typeof zone === "string" ? { timezone: zone } : {}) },
            createdBy: "user",
            createdAt: "2026-10-10T10:00:00.000Z",
            since: "2026-10-10T10:00:00.000Z",
            failures: 0,
          };
          crons.push(created);
          return json(route, created);
        }
        case "/api/verbs/update_cron": {
          const cron = cronById(body["cron_id"]);
          if (cron === undefined) {
            return json(route, { message: "no such cron" }, 404);
          }
          if (body["paused"] === true) {
            cron["paused"] = { at: "2026-10-10T10:00:00.000Z", by: "user" };
          } else {
            delete cron["paused"];
            cron["since"] = "2026-10-10T10:00:00.000Z";
          }
          return json(route, cron);
        }
        case "/api/verbs/remove_cron": {
          const cron = cronById(body["cron_id"]);
          if (cron === undefined) {
            return json(route, { message: "no such cron" }, 404);
          }
          cron["ended"] = { at: "2026-10-10T10:00:00.000Z", by: "user", reason: body["reason"] };
          return json(route, cron);
        }
        case "/api/society/timezone":
          timezone = String(body["timezone"]);
          return json(route, {
            name: "fixture",
            version: 1,
            createdAt: CREATED,
            channels: ["general", "governance", "asks"],
            timezone,
          });
        case "/api/verbs/remove_knowledge":
          societyTopics = societyTopics.filter((topic) => topic.topic !== body["topic"]);
          return json(route, {
            topic: body["topic"],
            project: null,
            removedBy: "user",
            removedAt: "2026-10-09T10:00:00.000Z",
          });
        case "/api/verbs/remove_skill":
          societySkills = societySkills.filter((skill) => skill.name !== body["name"]);
          return json(route, {
            name: body["name"],
            reason: body["reason"],
            removedBy: "user",
            removedAt: "2026-10-09T10:00:00.000Z",
          });
        case "/api/agents/desk/effort":
          deskEffort = typeof body["effort"] === "string" ? body["effort"] : null;
          return json(
            route,
            member("desk", "concierge", deskProjects, deskModel, deskRunner, deskEffort, deskCli),
          );
        case "/api/projects/lab/runner": {
          // laptop, where lab lives, is away: nothing travels unless the user says to go without it.
          const without = body["withoutBranches"] === true;
          if (lab.runner === "laptop" && !without) {
            return json(
              route,
              {
                error: "SOURCE_AWAY",
                message:
                  "runner laptop, where lab lives, is not connected, so nothing can travel. Staying on laptop: its local branches and worktrees; its whole history, since lab has no remote (pod would start an empty repository). Move it without them to go ahead",
              },
              409,
            );
          }
          const from = lab.runner;
          lab = { ...lab, runner: String(body["runner"]) };
          return json(route, {
            project: lab,
            carried: without ? null : 12,
            released: without
              ? null
              : { ok: true, detail: `${from} removed 2 worktree(s) and its clone` },
          });
        }
        case "/api/agents/desk/runner":
          deskRunner = typeof body["runner"] === "string" ? body["runner"] : null;
          return json(
            route,
            member("desk", "concierge", deskProjects, deskModel, deskRunner, deskEffort, deskCli),
          );
        case "/api/wake":
          return json(route, {
            id: "01M3Q2EEEEEEEEEEEEEEEEEEE1",
            ts: CREATED,
            type: "wake.requested",
            actor: "user",
            payload: body,
          });
        case "/api/verbs/open_thread": {
          // An open sent again with its key is answered with the thread it opened, as the board does.
          const key = body["idempotency_key"];
          const opened = [...asks.values()].find(
            (each) => key !== undefined && each.thread["idempotencyKey"] === key,
          );
          if (opened !== undefined) {
            return json(route, opened.thread);
          }
          const thread = {
            id: `01M3Q2HHHHHHHHHHHHHHHHHHH${asks.size + 2}`,
            channel: body["channel"],
            title: body["title"],
            state: "open",
            openedBy: "user",
            openedAt: "2026-09-29T10:00:00.000Z",
            ...(key === undefined ? {} : { idempotencyKey: key }),
            body: "",
          };
          asks.set(thread.id, { thread, messages: [] });
          return answerOrLose(route, thread, lostOpens.shift());
        }
        case "/api/verbs/post_message": {
          // A post sent again with its key is answered with the one stored, as the board does.
          const key = body["idempotency_key"];
          const keyed = key === undefined ? {} : { idempotencyKey: key };
          const ask = asks.get(String(body["thread_id"]));
          const place = ask?.messages ?? threadMessages;
          const stored = place.find((each) => key !== undefined && each["idempotencyKey"] === key);
          if (stored !== undefined) {
            return json(route, stored);
          }
          const answer = (posted: Record<string, unknown>): Promise<void> =>
            answerOrLose(route, posted, lostAnswers.shift());
          if (ask !== undefined) {
            const posted = {
              ...askMessage(
                `01M3Q2KKKKKKKKKKKKKKKKKKK${ask.messages.length}`,
                String(ask.thread["id"]),
                "user",
                String(body["body"]),
              ),
              ts: "2026-09-29T10:00:00.000Z",
              ...keyed,
            };
            ask.messages.push(posted);
            answering = String(ask.thread["id"]);
            return answer(posted);
          }
          const posted = {
            id: `01M3Q2AAAAAAAAAAAAAAAAAAB${threadMessages.length + 1}`,
            author: "user",
            channel: "lab/general",
            thread: body["thread_id"],
            ts: "2026-09-29T10:00:00.000Z",
            mentions: [],
            body: body["body"],
            ...keyed,
          };
          threadMessages.push(posted);
          if (body["thread_id"] === STAGE_TASK) {
            waitingAsk = false;
          }
          return answer(posted);
        }
        case "/api/pause":
        case "/api/resume":
          paused = pathname === "/api/pause";
          return json(route, { paused });
        case `/api/enrollments/${ENROLLING_CODE}/approve`:
          // The board refuses a name a runner has, as it does any time.
          if (runnerRecords().some((each) => each["name"] === body["name"])) {
            return json(
              route,
              { error: "ALREADY_EXISTS", message: `runner ${String(body["name"])} already exists` },
              409,
            );
          }
          enrolling = false;
          return json(route, {
            name: body["name"],
            os: "darwin",
            clis: [],
            capabilities: [],
            status: "disconnected",
          });
        case `/api/enrollments/${ENROLLING_CODE}/deny`:
          enrolling = false;
          return json(route, { denied: true });
        case `/api/turns/${DESK_TURN_IN_FLIGHT}/stop`:
          if (!inFlight) {
            return json(route, { message: "the turn is not in flight" }, 404);
          }
          inFlight = false;
          return json(route, { stopped: true });
        default:
          return json(route, { message: `no fake for ${pathname}` }, 404);
      }
    }
    if (pathname === "/api/messages") {
      // Where each message the text names is, as the board finds it.
      const ids = (new URL(request.url()).searchParams.get("ids") ?? "").split(",");
      const known: Array<{
        id: string;
        author: string;
        channel: string;
        ts: string;
        thread?: string;
      }> = [HANDOVER, PITCH, ...LAB_GENERAL];
      return json(
        route,
        known
          .filter((message) => ids.includes(message.id))
          .map((message) => ({
            id: message.id,
            author: message.author,
            channel: message.channel,
            ...(message.thread === undefined ? {} : { thread: message.thread }),
            ts: message.ts,
          })),
      );
    }
    if (pathname === "/api/tokens") {
      const use = tokens(new URL(request.url()).searchParams.get("window") ?? "24h", crowded);
      return json(
        route,
        options.retired === true && use.window === "all"
          ? { ...use, citizens: [RETIRED_TOKENS, ...use.citizens] }
          : use,
      );
    }
    if (pathname === "/api/metrics") {
      return json(route, metrics(new URL(request.url()).searchParams.get("window") ?? "7d"));
    }
    if (pathname.startsWith("/api/images/")) {
      const kept = userImages.get(pathname.slice("/api/images/".length));
      if (kept !== undefined) {
        return route.fulfill({ contentType: "image/png", body: kept });
      }
      return pathname === `/api/images/${UPLOADED_IMAGE}`
        ? route.fulfill({ contentType: "image/png", body: screenshot })
        : json(route, { error: "NOT_FOUND", message: "image not found" }, 404);
    }
    const files = `/api/tasks/${STAGE_TASK}/files`;
    if (pathname === files || pathname.startsWith(`${files}/`)) {
      const file = TASK_FILES[decodeURIComponent(pathname.slice(files.length + 1))];
      return file === undefined
        ? json(route, { error: "NOT_FOUND", message: "not on the branch" }, 404)
        : json(route, file);
    }
    const labFiles = "/api/projects/lab/files";
    if (pathname === labFiles || pathname.startsWith(`${labFiles}/`)) {
      // The clone holds main and next; a branch named default since has nothing until a turn there.
      const branch =
        lab.defaultBranch === "main"
          ? LAB_FILES
          : lab.defaultBranch === "next"
            ? LAB_NEXT_FILES
            : {};
      const file = branch[decodeURIComponent(pathname.slice(labFiles.length + 1))];
      return file === undefined
        ? json(route, { error: "NOT_FOUND", message: "not on the branch" }, 404)
        : json(route, file);
    }
    const diffs = `/api/tasks/${STAGE_TASK}/diff/`;
    if (pathname.startsWith(diffs)) {
      const diff = TASK_DIFFS[decodeURIComponent(pathname.slice(diffs.length))];
      return diff === undefined
        ? json(route, { error: "NOT_FOUND", message: "the branch did not change it" }, 404)
        : json(route, diff);
    }
    if (labChannels.some((each) => pathname === `/api/channels/lab/${each.name}`)) {
      return json(route, []);
    }
    // The board parses a task's, a thread's, or a proposal's id and a channel's reference before
    // it reads a file, and refuses one that isn't, as a typed address can hold.
    const id = /^\/api\/(?:tasks|threads|proposals)\/([^/]+)(?:\/thread)?$/.exec(pathname)?.[1];
    const ref = /^\/api\/channels\/(.+)$/.exec(pathname)?.[1];
    if (id !== undefined && !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(decodeURIComponent(id))) {
      return json(route, { error: "VALIDATION", message: "expected a ULID" }, 400);
    }
    if (
      ref !== undefined &&
      !/^(?:[a-z0-9][a-z0-9-]{0,31}\/)?[a-z0-9][a-z0-9-]{0,31}$/.test(decodeURIComponent(ref))
    ) {
      return json(
        route,
        { error: "VALIDATION", message: "expected <channel> or <project>/<channel>" },
        400,
      );
    }
    const ask = asks.get(pathname.slice("/api/threads/".length));
    if (pathname.startsWith("/api/threads/") && ask !== undefined) {
      return json(route, { thread: ask.thread, messages: ask.messages });
    }
    switch (pathname) {
      // Streams stay open and quiet, as a board with nothing happening does.
      case "/api/events/stream":
      case "/api/turns/stream":
        return undefined;
      case "/api/me":
        return json(route, {
          name: "user",
          role: "user",
          ...(options.github === true
            ? {
                signIn: {
                  login: "octocat",
                  avatarUrl: "https://avatars.githubusercontent.com/u/583231?v=4",
                },
              }
            : {}),
        });
      case "/api/society":
        return json(route, {
          name: "fixture",
          version: 1,
          createdAt: CREATED,
          channels: ["general", "governance", "asks"],
          timezone,
        });
      case "/api/crons":
        return json(route, crons);
      case "/api/members":
        return json(route, [
          member("desk", "concierge", deskProjects, deskModel, deskRunner, deskEffort, deskCli),
          member("stew", "steward", [], null, crowded ? "stellaris-runner-0" : null),
          ...(crowded ? [member("hal", "investigator", [], null, "stellaris-runner-1")] : []),
          ...(options.retired === true
            ? [{ ...member("ada", "researcher"), status: "retired", retiredAt: CREATED }]
            : []),
          ...(options.heartbeats === true ? [member("ren", "researcher", ["lab"])] : []),
          ...(options.pooled === true
            ? [
                member("bo", "researcher", [], "claude-sonnet-4-6", "rig", null, "antigravity"),
                member("cy", "researcher", [], "gemini-3.1-pro", "rig", null, "antigravity"),
              ]
            : []),
        ]);
      case "/api/version":
        return json(route, { version: "0.3.11" });
      case "/api/runners":
        return json(route, runnerRecords());
      case "/api/agents/desk/models": {
        const cli = searchParams.get("cli") ?? deskCli;
        return json(route, {
          runner: "pod",
          cli,
          models: cli === "codex" ? CODEX_MODELS : cli === "grok" ? grokModels() : CLAUDE_MODELS,
        });
      }
      case "/api/agents/desk/turns":
        return json(route, options.longReport === true ? [DESK_TURN, DESK_LONG_TURN] : [DESK_TURN]);
      case `/api/agents/desk/turns/${DESK_TURN_ID}`:
        return json(route, DESK_TRANSCRIPT);
      case "/api/agents/ren/turns":
        return json(route, options.heartbeats === true ? REN_TURNS : []);
      case "/api/agents/desk/memory":
        return json(route, { body: "# Core memory\n\n- The user writes names plainly." });
      case "/api/agents/desk/skills":
        return json(route, [
          {
            name: "routing",
            summary: "Send a post to who can act on it.",
            scope: "own",
            path: "/x",
          },
        ]);
      case "/api/agents/desk/history":
        return json(route, DESK_HISTORY);
      case `/api/agents/desk/history/${DESK_TURN_COMMIT}`:
        return json(route, DESK_TURN_CHANGE);
      case "/api/agents/desk/conflicts":
        return json(route, [
          {
            path: "memory/core.md.conflict-0000ABCD",
            file: "memory/core.md",
            since: new Date(Date.now() - 2 * 86_400_000).toISOString(),
          },
        ]);
      case "/api/projects/lab/dashboard":
        return json(route, {
          project: "lab",
          revision: 3,
          body: "# Lab dashboard\n\nThroughput is steady.",
        });
      case "/api/projects/lab/knowledge":
        return json(route, [LAB_TOPIC]);
      case "/api/society/knowledge":
        return json(route, societyTopics);
      case "/api/roles":
        return json(route, [
          role("concierge", ["user_post"], true),
          role("steward", ["ops_event"]),
        ]);
      case "/api/projects":
        return json(route, [lab, ...(archived ? [ARCHIVED_PROJECT] : []), ...podProjects]);
      case "/api/projects/lab/tasks":
        return json(route, linked ? [task, LINKED] : [task]);
      case `/api/tasks/${STAGE_TASK}`:
        return json(route, task);
      case `/api/tasks/${LINKED_TASK}`:
        return json(route, LINKED);
      case `/api/threads/${LINKED_TASK}`:
        return json(route, { thread: LINKED_THREAD, messages: [TO_STUDY] });
      case `/api/tasks/${STAGE_TASK}/changes`:
        return json(route, TASK_CHANGES);
      case "/api/projects/iphone/tasks":
      case "/api/projects/iphone/knowledge":
        return json(route, []);
      case "/api/channels/lab/general":
        return json(
          route,
          options.uploads === true ? [...LAB_GENERAL, CHANNEL_SCREENSHOT] : LAB_GENERAL,
        );
      case "/api/projects/iphone/dashboard":
        return json(route, { project: "iphone", revision: 0, body: "" });
      case "/api/channels/iphone/general":
        return json(route, [ARCHIVED_POST]);
      case `/api/proposals/${ARCHIVE_PROPOSAL}`:
        return json(route, ARCHIVE);
      case `/api/threads/${ARCHIVE_PROPOSAL}`:
        return json(route, { thread: ARCHIVE_THREAD, messages: [ARCHIVE_PITCH] });
      case "/api/threads":
        return json(route, [
          ...(unread ? GOVERNANCE_TOPICS : []),
          ...(archived
            ? [{ ...ARCHIVE_THREAD, messages: 1, lastMessageId: ARCHIVE_PITCH.id }]
            : []),
          {
            ...TASK_THREAD,
            messages: threadMessages.length,
            lastMessageId: threadMessages.at(-1)?.["id"] ?? null,
          },
          ...(options.heartbeats === true
            ? [{ ...BENCH_THREAD, messages: 0, lastMessageId: null }]
            : []),
          {
            ...proposalThread(),
            messages: proposalMessages.length,
            lastMessageId: proposalMessages.at(-1)?.["id"] ?? null,
          },
          ...[...asks.values()].map(({ thread, messages }) => ({
            ...thread,
            messages: messages.length,
            lastMessageId: messages.at(-1)?.["id"] ?? null,
            lastAuthor: messages.at(-1)?.["author"] ?? null,
          })),
        ]);
      case `/api/threads/${SKILL_PROPOSAL}`:
        return json(route, { thread: proposalThread(), messages: proposalMessages });
      case "/api/requests":
        return json(route, waitingAsk ? [{ message: ASK, thread: TASK_THREAD }] : []);
      case `/api/threads/${STAGE_TASK}`:
        return json(route, { thread: TASK_THREAD, messages: threadMessages });
      case "/api/skills":
        return json(route, societySkills);
      case `/api/skills/${SOCIETY_SKILL.name}/files`:
        return societySkills.some((skill) => skill.name === SOCIETY_SKILL.name)
          ? json(route, SOCIETY_SKILL_FILES)
          : json(route, { error: "NOT_FOUND", message: "the society has no skill uv-setup" }, 404);
      case "/api/channels/general":
        return json(route, unread ? [SOCIETY_POST] : []);
      case "/api/channels/governance":
      case "/api/channels/asks":
        return json(route, []);
      case "/api/scheduler":
        return json(route, {
          paused,
          running: [
            ...(answering === null ? [] : [`desk/society/${answering}`]),
            ...(inFlight ? ["desk/society"] : []),
            ...working,
          ],
          pending: queued,
          resident: [],
          signals: ["role_gap:lab:referee"],
          turns: inFlight
            ? [
                {
                  turnId: DESK_TURN_IN_FLIGHT,
                  agent: "desk",
                  scope: "society",
                  cli: "claude",
                  askedIn: "general",
                  steerable: true,
                  stoppable: true,
                },
              ]
            : [],
        });
      case "/api/signals":
        return json(route, SIGNALS);
      case "/api/enrollments":
        return json(route, enrolling ? [enrollment] : []);
      case "/api/channels":
        return json(route, [
          unread
            ? { ...channel("general"), messages: 1, lastMessageId: SOCIETY_POST.id }
            : channel("general"),
          channel("governance"),
          channel("asks"),
          {
            ...channel("general"),
            ref: "lab/general",
            project: "lab",
            ...(unread
              ? { messages: LAB_GENERAL.length, lastMessageId: LAB_GENERAL.at(-1)?.id ?? null }
              : {}),
          },
          ...labChannels.map((each) => ({
            ...channel(each.name),
            ref: `lab/${each.name}`,
            project: "lab",
            ...(each.archived === undefined ? {} : { archived: each.archived }),
          })),
          ...(archived
            ? [{ ...channel("general"), ref: "iphone/general", project: "iphone", messages: 1 }]
            : []),
        ]);
      case "/api/proposals":
        return json(route, archived ? [proposal, ARCHIVE] : [proposal]);
      case `/api/proposals/${SKILL_PROPOSAL}`:
        return json(route, proposal);
      case `/api/proposals/${SKILL_PROPOSAL}/files`:
        return json(route, SKILL_FILES);
      default:
        return json(route, { message: `no fake for ${pathname}` }, 404);
    }
  });
  return {
    writes,
    refuseNext: (message) => {
      refusal = message;
    },
    setWorking: (running, waiting = 0) => {
      working = WORKERS.slice(0, running).map((name) => `${name}/lab`);
      queued = WORKERS.slice(running, running + waiting).map((name) => `${name}/lab`);
    },
    loseNextPostAnswer: (how = "reset") => {
      lostAnswers.push(how);
    },
    loseNextOpenAnswer: (how = "reset") => {
      lostOpens.push(how);
    },
    stored: (text) =>
      [...threadMessages, ...[...asks.values()].flatMap((each) => each.messages)].filter(
        (each) => each["body"] === text,
      ).length,
    opened: (title) => [...asks.values()].filter((each) => each.thread["title"] === title).length,
    setPodHoldings: (capabilities, projects) => {
      podCapabilities = capabilities;
      podProjects = projects.map((slug) => ({
        ...PROJECT,
        slug,
        name: slug,
        members: [],
        runner: named("pod"),
      }));
    },
    setSync: (sync, runner = "studio") => {
      if (sync === null) {
        syncs.delete(runner);
      } else {
        syncs.set(runner, sync);
      }
    },
  };
}
