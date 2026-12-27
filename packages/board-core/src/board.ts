import { chmod, cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { decodeTime, encodeTime, monotonicFactory } from "ulid";
import { z } from "zod";
import {
  ASK_CHANNEL,
  AgentSchema,
  CHANNEL_POST_WAIT_MS,
  ArchiveProposalSchema,
  currentStage,
  channelRef,
  ChannelProposalSchema,
  CliKindSchema,
  CommitIdSchema,
  conflictCopyOf,
  CRON_FLOOR_MS,
  cronFailure,
  CronFrontmatterSchema,
  cronStoppedAt,
  fireTimes,
  firesInTask,
  heldOn,
  isOneTime,
  shortestGapMs,
  TimeZoneSchema,
  DashboardSchema,
  EditedDashboardSchema,
  EditedKnowledgeSchema,
  DecisionSchema,
  describeCharter,
  EffortSchema,
  githubRepository,
  IMAGE_KIND_NAMES,
  IMAGE_LIMIT_BYTES,
  IMAGE_SCHEME,
  imageDescription,
  imageIdOf,
  ImageNameSchema,
  imageTypeOf,
  IsoDateTimeSchema,
  isBoardChannel,
  KnowledgeSchema,
  RemovedKnowledgeSchema,
  RemovedSkillSchema,
  mayHoldStage,
  MemberProposalSchema,
  MemberSchema,
  ModelNameSchema,
  MessageFrontmatterSchema,
  MessageRefSchema,
  NameSchema,
  OpsSignalSchema,
  parsePullRequestUrl,
  PullRequestLinkSchema,
  sameRepository,
  USER_NAME,
  USER_ROLE,
  userPostWakesDesk,
  parseChannelRef,
  PROJECT_DEFAULT_CHANNELS,
  ProjectSchema,
  ProposalCharterSchemas,
  ProposalFrontmatterSchema,
  isSafeRelativePath,
  proposalApprovers,
  ReallocationProposalSchema,
  applyRoleChanges,
  roleChangeLines,
  type ReallocationProposal,
  RetirementProposalSchema,
  RoleCharterSchema,
  RunnerSchema,
  RunnerSyncSchema,
  mergeQuota,
  quotaChanged,
  SEED_ROLES,
  SKILL_BYTES_LIMIT,
  SKILL_FILES_LIMIT,
  SkillProposalSchema,
  stageIndex,
  SOCIETY_CHANNELS,
  SOCIETY_SCOPE,
  SocietySchema,
  TaskFrontmatterSchema,
  ThreadFrontmatterSchema,
  VerbInputs,
  wakeScope,
  type Agent,
  type ArchivedChannel,
  type BoardEvent,
  type ChannelRef,
  type CompletionEffect,
  type CliGaps,
  type CliKind,
  type CliQuota,
  type Cron,
  type CronSchedule,
  type Dashboard,
  type EditedDashboard,
  type EditedKnowledge,
  type Decision,
  type GitIdentityPart,
  type HomeConflict,
  type HomeFileDiff,
  type HomeHistory,
  type ImageFile,
  type ImageType,
  type Knowledge,
  type RemovedKnowledge,
  type RemovedSkill,
  type Member,
  type MemberProposal,
  type Message,
  type MessageFrontmatter,
  type MessageNotice,
  type MessageRef,
  type MessageStep,
  type Name,
  type OpsSignal,
  type PlanEditStage,
  type PlanStage,
  type Project,
  type Proposal,
  type ProposalKind,
  type ProposalOrigin,
  type ProposalStatus,
  type RoleCharter,
  type RoleCharterInput,
  type Runner,
  type RunnerRemoved,
  type RunnerRenamed,
  type RunnerSync,
  type RunnerSyncProgress,
  type BoardStreamStart,
  type Skill,
  type SkillFileContent,
  type SkillFiles,
  type SkillProposal,
  type Stage,
  type StageId,
  type Society,
  type Task,
  type TaskFrontmatter,
  type TaskStep,
  type Thread,
  type ThreadSubject,
  type Ulid,
  type VerbArgs,
  type VerbInput,
  type VerbName,
  type WorkspaceConversation,
  SessionsFileSchema,
  TurnRecordSchema,
  WakeRequestSchema,
  type BoardEvent as BoardLogEvent,
  type SessionsFile,
  TranscriptEntrySchema,
  UlidSchema,
  type TranscriptEntry,
  type TurnHistoryEntry,
  type TurnRecord,
  type WakeRequestInput,
  channelConversation,
  placeConversation,
  conversationPart,
  boardActionsIn,
  type Metrics,
  type MetricsWindow,
  type TokenUse,
  type UploadedImage,
  RunnerOsSchema,
} from "@stellaris/shared";
import { MENTION_PATTERN } from "@stellaris/shared/mentions";
import { BoardError } from "./errors.js";
import { EventLog, type EventLogWarnings } from "./events.js";
import { FileTree, type StreamedFile } from "./files.js";
import { HomeRepos } from "./homes.js";
import { withoutMetadata } from "@stellaris/shared/image-metadata";
import { MoveRepos } from "./moves.js";
import { postMentions } from "./mentions.js";
import type { MatchingCitizen } from "./mention-matching.js";
import { MetricsIndex } from "./metrics-index.js";
import { signalsIn, type SignalRecord } from "./signals.js";
import { entriesOf, turnHistoryIn } from "./turn-history.js";
import { transcriptToRead, TurnCounters } from "./turn-counters.js";
import {
  ensureDir,
  exists,
  listDirs,
  listFiles,
  parseLooseMarkdown,
  parseMarkdown,
  readJson,
  readLooseMarkdown,
  readMarkdown,
  writeFileAtomic,
  writeJson,
  writeMarkdown,
} from "./fs.js";
import { Mutex } from "./mutex.js";
import { ReadIndex, type FoundThread, type ReadIndexWrite } from "./read-index.js";
import { BoardPaths } from "./paths.js";
import { readSkillFolder, skillFileText } from "./skill-folder.js";
import { applyEdits, bodySha256 } from "./text-edits.js";
import { hashToken, mintToken } from "./tokens.js";

/** Who is acting. Resolved by the caller from a bearer token, never taken from verb arguments. */
export interface Actor {
  readonly name: Name;
  readonly role: Name;
  /** The scope of the turn a turn token was issued for; the digest it reads is that scope's. */
  readonly scope?: Name | undefined;
  /** The thread whose conversation that turn is in; without one, the scope's home conversation. */
  readonly thread?: Ulid | undefined;
  /** The channel, never general, whose conversation that turn is in. */
  readonly channel?: Name | undefined;
  /** The project whose channels' conversation that turn is in, for a turn in the society scope. */
  readonly place?: Name | undefined;
}

/** The board itself, for posts and events produced by infrastructure rather than a member. */
export const SYSTEM_ACTOR: Actor = { name: "board", role: USER_ROLE };

/** A turn in flight, as the server knows it: its citizen and the conversation it is in. */
export interface TurnInFlight {
  readonly agent: Name;
  readonly scope: Name;
  readonly thread?: Ulid | undefined;
  readonly channel?: Name | undefined;
  readonly place?: Name | undefined;
}

/**
 * Reads the image file a citizen's turn names, on the runner that turn runs on, refusing with a
 * `BoardError` a file it may not hand over.
 */
export type ImageSource = (actor: Actor, file: string) => Promise<Uint8Array>;

/**
 * Writes an image the board keeps to a file on the runner a citizen's turn runs on, in a folder of
 * that turn's own, and answers its path there, refusing with a `BoardError` when it cannot.
 */
export type ImageSink = (
  actor: Actor,
  image: { id: Ulid; type: ImageType; bytes: Uint8Array },
) => Promise<string>;

/** How many closing turns a workspace left with work on no branch gets before it is left alone. */
export const CLOSING_ATTEMPTS = 3;

/** The scheduler's default for `channelPostWaitMs`, which `unreadByConversation` takes when left out. */
export { CHANNEL_POST_WAIT_MS };

/** Whether a turn in flight is the one the actor acts from, which may end its own conversation. */
function ownTurn(actor: Actor, turn: TurnInFlight): boolean {
  return (
    turn.agent === actor.name &&
    turn.scope === actor.scope &&
    turn.thread === actor.thread &&
    turn.channel === actor.channel &&
    turn.place === actor.place
  );
}

function namesList(names: readonly string[]): string {
  return names.length <= 1
    ? (names[0] ?? "")
    : `${names.slice(0, -1).join(", ")} and ${names.at(-1) ?? ""}`;
}

export interface BoardOptions {
  /** Lease duration for claims. Renewed by every turn that touches the task. */
  readonly leaseMs?: number | undefined;
  /** Clock, injectable for tests. */
  readonly now?: (() => Date) | undefined;
  /** Where the board says what it reads past, as an event of a type it doesn't know; silent unset. */
  readonly log?: EventLogWarnings | undefined;
}

export interface InitInput {
  readonly name: string;
}

export interface AddProjectInput {
  readonly slug: Name;
  readonly name?: string | undefined;
  readonly repo?: string | null | undefined;
  readonly defaultBranch?: string | undefined;
  readonly channels?: readonly Name[] | undefined;
  readonly requiredCapabilities?: readonly string[] | undefined;
  readonly onDone?: CompletionEffect | undefined;
}

export interface AddAgentInput {
  readonly name: Name;
  readonly role: Name;
  readonly cli: CliKind | null;
  readonly model?: string | undefined;
  readonly homeRunner?: Name | undefined;
  readonly memberships?: readonly Name[] | undefined;
  readonly subscriptions?: readonly ChannelRef[] | undefined;
  /** Direction from a member proposal, written into the agent's role file under the charter. */
  readonly seedInstructions?: string | undefined;
}

export interface RetireAgentInput {
  readonly name: Name;
  readonly reason: string;
}

export interface AddChannelInput {
  /** The project, or null for a society channel. */
  readonly project: Name | null;
  readonly name: Name;
  readonly purpose: string;
}

export interface AddReplicaInput {
  readonly project: Name;
  readonly role: Name;
}

export interface RunnerPatch {
  readonly status?: Runner["status"] | undefined;
  readonly os?: Runner["os"] | undefined;
  readonly clis?: readonly CliKind[] | undefined;
  readonly capabilities?: readonly string[] | undefined;
  readonly version?: string | undefined;
  /**
   * What the runner's account lacks of a git identity, as its hello reported; null when the hello
   * said nothing, as an older runner's does, which drops what an earlier one reported.
   */
  readonly gitIdentityMissing?: readonly GitIdentityPart[] | null | undefined;
  /**
   * What the CLIs it offers lack there, as its hello reported; null when the hello said nothing, as
   * an older runner's does, which drops what an earlier one reported.
   */
  readonly cliGaps?: CliGaps | null | undefined;
  /** The sync of the runner's board copy its hello started; null drops it, as an older runner's does. */
  readonly sync?: RunnerSync | null | undefined;
}

/** What a walk of a home skips: the repository itself, transcripts, and the CLIs' configuration. */
const SKIPPED_IN_HOME = new Set([".git", "turns", ".claude", ".codex"]);

/** How many conversations' session records a runner's rename reads, or writes, at once. */
const SESSION_BATCH = 64;

/** What a switch of a citizen's CLI logs with `agent.configured`, as far as the counters read it. */
const CliSwitchSchema = z.object({
  agent: NameSchema,
  cli: CliKindSchema,
  previous: z.object({ cli: CliKindSchema }),
});

/** Runner token hashes by runner name, kept in the state directory rather than the projection. */
const RunnerTokensSchema = z.object({
  runners: z.record(z.string(), z.object({ tokenHash: z.string().min(1) })),
});

/** The user's sign-ins, by token hash; kept outside the projection, like every token. */
const SignInsSchema = z.object({
  signIns: z
    .array(
      z.object({
        tokenHash: z.string().min(1),
        login: z.string().min(1),
        /** The account's picture, when GitHub gave one on its own avatar host. */
        avatarUrl: z.url().optional(),
        createdAt: IsoDateTimeSchema,
        expiresAt: IsoDateTimeSchema,
      }),
    )
    .default([]),
});
type SignInRecord = z.infer<typeof SignInsSchema>["signIns"][number];

export interface DigestResult {
  readonly messages: Message[];
  readonly cursor: Ulid | null;
}

/** A message that asks something of the user and waits for an answer, with the thread it is in. */
export interface UserRequest {
  readonly message: Message;
  readonly thread: Thread | null;
}

/** A thread as a list shows it: the record, how many messages it holds, its newest, and who wrote that. */
export interface ThreadSummary extends Thread {
  readonly messages: number;
  readonly lastMessageId: Ulid | null;
  readonly lastAuthor: Name | null;
}

/** A channel as a navigator lists it: where it is and when it last spoke. */
export interface ChannelSummary {
  readonly ref: ChannelRef;
  readonly project: Name | null;
  readonly name: Name;
  readonly messages: number;
  readonly lastMessageId: Ulid | null;
  readonly lastAt: string | null;
  /** Set for an archived channel, which is listed for its history and takes nothing new. */
  readonly archived?: ArchivedChannel;
}

/** What joining a project returns: the member, and the project's open channels it does not follow. */
export type JoinedProject = Agent & { readonly otherChannels: readonly ChannelRef[] };

export interface SearchHit {
  readonly kind: "message" | "task" | "knowledge" | "skill" | "memory";
  readonly ref: string;
  readonly snippet: string;
}

export interface TaskLocation {
  readonly project: Name;
  readonly file: string;
  readonly task: Task;
}

/** A task as `get_task` returns it: the record and what has been said in its thread. */
export type TaskWithThread = Task & { readonly messages: readonly Message[] };

/**
 * A member's digest cursors, one per conversation a turn has read in: a scope's home conversation
 * under the scope's name, a thread's under `scope/thread`, a channel's under `scope/#channel`, and
 * a project's channels' in the society scope under `society/~project`. `digest` is where a
 * conversation without a cursor of its own starts: null for a member's stored cursors, the read's
 * own `since_cursor` otherwise. `channelsFrom` and `placesFrom` are each scope's cursor when
 * conversations came to channels and to projects' channels seen from the society scope, where
 * every such conversation of it starts, so what the member had read before is not unread again.
 */
const CursorsSchema = z.object({
  digest: z.string().nullable(),
  scopes: z.record(z.string(), z.string()).default({}),
  channelsFrom: z.record(z.string(), z.string().nullable()).default({}),
  placesFrom: z.record(z.string(), z.string().nullable()).default({}),
  /** How far a work role has read news, which goes to whichever of its general conversations reads first. */
  news: z.string().optional(),
});
type Cursors = z.infer<typeof CursorsSchema>;

const NO_CURSORS: Cursors = {
  digest: null,
  scopes: {},
  channelsFrom: {},
  placesFrom: {},
};

/**
 * A conversation with unread digest messages: a scope's home, one of its channels, a thread, or,
 * in the society scope, a project's channels.
 */
export interface UnreadConversation {
  scope: Name;
  thread: Ulid | null;
  channel: Name | null;
  place: Name | null;
  count: number;
}

/**
 * A message of a digest, with the conversation it is filed in: its scope and, but for the home,
 * its part, a thread's id, `#channel`, or `~project` as `conversationPart` gives. News is read by
 * any general conversation. `asked` marks a post that mentions the reader, or for the front desk
 * the user's post that wakes it and the user's step note.
 */
interface DigestEntry {
  scope: Name;
  part: string | null;
  message: Message;
  news?: true;
  asked?: true;
}

/**
 * Which of a thread's posts ask a reader for a turn: none once it has closed, every one, only
 * those that ask the reader, or those and the ones that mention the user, for a task's creator.
 */
type ThreadCount = "none" | "every" | "asked" | "asks-user";

/** Where a conversation's cursor is kept. */
function conversationKey(scope: string, part: string | null): string {
  return part === null ? scope : `${scope}/${part}`;
}

/** A conversation part's channel, for `#channel`, else undefined. */
function channelOfPart(part: string | null | undefined): Name | undefined {
  return part?.startsWith("#") === true ? part.slice(1) : undefined;
}

/** A conversation part's project, for `~project`, else undefined. */
function placeOfPart(part: string | null | undefined): Name | undefined {
  return part?.startsWith("~") === true ? part.slice(1) : undefined;
}

/** A conversation part's thread, for anything but a channel's or a project's, else undefined. */
function threadOfPart(part: string | null | undefined): Ulid | undefined {
  return part === null || part === undefined || part.startsWith("#") || part.startsWith("~")
    ? undefined
    : part;
}

/** Where a channel of a scope starts when it has no cursor of its own. */
function channelStart(cursors: Cursors, scope: string): Ulid | null {
  const from = cursors.channelsFrom[scope];
  return from === undefined ? cursors.digest : from;
}

/** Where a project's conversation in a scope starts when it has no cursor of its own. */
function placeStart(cursors: Cursors, scope: string): Ulid | null {
  const from = cursors.placesFrom[scope];
  return from === undefined ? cursors.digest : from;
}

/**
 * Where a citizen's news resumes: its own cursor, else as far as its general conversations have
 * read, which is where news was filed before it had a cursor of its own.
 */
function newsStart(cursors: Cursors): Ulid | null {
  if (cursors.news !== undefined) {
    return cursors.news;
  }
  const homes = Object.entries(cursors.scopes)
    .filter(([key]) => !key.includes("/"))
    .map(([, id]) => id)
    .toSorted();
  return homes.at(-1) ?? cursors.digest;
}

/**
 * Where a conversation's digest resumes: a scope's home, one of its channels, one of its threads,
 * or a project's channels seen from it.
 */
function cursorOf(cursors: Cursors, scope: string, part: string | null = null): Ulid | null {
  if (part === null) {
    return cursors.scopes[scope] ?? cursors.digest;
  }
  return (
    cursors.scopes[conversationKey(scope, part)] ??
    (part.startsWith("#")
      ? channelStart(cursors, scope)
      : part.startsWith("~")
        ? placeStart(cursors, scope)
        : cursors.digest)
  );
}

/** Oldest message first. */
function orNotFound(found: FoundThread | null, id: Ulid): FoundThread {
  if (found === null) {
    throw new BoardError("NOT_FOUND", `thread ${id} not found`);
  }
  return found;
}

/**
 * The author of a message's file, `<id>-<author>.md`, read from its name. Compared whole, since a
 * name may end another's: `rev-a`'s files end in `-a.md` too.
 */
function authorOfFile(file: string): Name {
  return file.slice(27, -".md".length);
}

function byId(a: { message: Message }, b: { message: Message }): number {
  return a.message.id < b.message.id ? -1 : a.message.id > b.message.id ? 1 : 0;
}

/** When a turn happened, for comparing turns: its end, else its start. */
function turnTime(record: TurnRecord): string {
  return record.endedAt ?? record.startedAt;
}

/** Which conversation of its scope a turn ran in, for the roster's line: none for the home. */
function turnConversation(record: TurnRecord): string {
  return record.thread !== undefined
    ? ` in thread ${record.thread}`
    : record.channel !== undefined
      ? ` in #${record.channel}`
      : record.place !== undefined
        ? ` in ${record.place}'s channels`
        : "";
}

const PausedSchema = z.object({ paused: z.boolean() });

const DEFAULT_LEASE_MS = 30 * 60 * 1000;

/**
 * How many of an author's latest posts in a thread or channel a post's idempotency key is looked for
 * among. A client sends a post again soon after losing its answer, so its key is among these; one
 * sent again after the author posted this many more there, as the app can after a fresh start, is
 * stored as a new post. The look reads at most this many small files.
 */
export const IDEMPOTENCY_LOOKBACK = 20;

/**
 * How many of the newest threads of a channel's project, or of the society's channels, an open's
 * idempotency key is looked for among, whoever opened them: a thread's file is named by its id
 * alone, so its opener's own can't be picked by name as a post's can. A client opens again soon
 * after losing the answer; one that opens again after this many more threads opened there, by
 * anyone, gets a new thread. The look reads at most this many small files.
 */
export const THREAD_IDEMPOTENCY_LOOKBACK = 50;

/**
 * Free text quoted in a board notice, its mentions written as plain names so they wake nobody. Every
 * `@name` goes, in code too, since code in the text alone may not be code in the post it is quoted in.
 */
function withoutMentions(text: string): string {
  return text.replaceAll(MENTION_PATTERN, "$1$2");
}

/** The skill a proposal publishes from its proposer's home, or null for any other proposal. */
function skillFolderOf(proposal: Proposal): Name | null {
  if (proposal.kind !== "skill") {
    return null;
  }
  const parsed = SkillProposalSchema.safeParse(proposal.charter);
  return parsed.success ? parsed.data.name : null;
}

/** Whether a proposal was filed from a conversation: its scope, and its thread, channel, or project. */
function proposedFrom(origin: ProposalOrigin | undefined, where: ProposalOrigin): boolean {
  return (
    origin !== undefined &&
    origin.scope === where.scope &&
    origin.thread === where.thread &&
    origin.channel === where.channel &&
    origin.place === where.place
  );
}

/** The later of two leases given as ISO times, either of which may be null. */
function latestLease(a: string | null, b: string | null): string | null {
  return a === null ? b : b === null || a >= b ? a : b;
}

function megabytes(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, "");
}

/** Roles that may write society knowledge and remove the society's skills. */
const CURATING_ROLES: readonly Name[] = [USER_ROLE, "steward"];

/** The heading under which a member's own seed instructions live in its role file. */
const SEED_INSTRUCTIONS_HEADING = "## Seed instructions";

/** The wake trigger that marks a role as a reader of operations signals, such as the steward. */
const OPS_WAKE_TRIGGER = "ops_event";

/**
 * The wake trigger that marks a role as the front desk, woken by the user's asks and by the user's
 * other posts that name nobody else who wakes.
 */
const FRONT_DESK_TRIGGER = "user_post";

/** Where readers of operations signals follow governance; proposals reach them as threads. */
const OPS_CHANNELS: readonly ChannelRef[] = ["governance"];

/** Where the front desk follows the user's asks, whose closing summaries nobody else reads. */
const FRONT_DESK_CHANNELS: readonly ChannelRef[] = [ASK_CHANNEL];

/** The one-time alignments a society has had, by name, kept in `state/alignments.json`. */
const AlignmentsSchema = z.object({ applied: z.array(z.string()).default([]) });

/** The line a project's dashboard begins with. */
const DASHBOARD_LINE = "The project's members keep this page current with update_dashboard.";

/** Roles that may change gates and completion effects, move work back, and release or abandon it for others. */
const PLANNING_ROLES: readonly Name[] = [USER_ROLE, "steward", "concierge"];

/** Roles that may add a citizen to a project or remove one, beyond the citizen itself. */
const REALLOCATING_ROLES: readonly Name[] = [USER_ROLE, "steward", "concierge"];

/** What a new citizen's memory/core.md and profile.md hold until the citizen writes them. */
const MEMORY_CORE_TEMPLATE =
  "# Core memory\n\nShort, curated, loaded on every turn. Keep entries that change future behavior and hold across tasks.\n";
const PROFILE_TEMPLATE =
  "# Profile\n\nOne short paragraph, kept current: what I do well, what I am working on, and what to send my way. The board projects this into the roster the front desk reads.\n";

/** Whether a file's body holds more than the template the board wrote, whitespace aside. */
function writtenPast(body: string, template: string): boolean {
  return body.trim().length > 0 && body.trim() !== template.trim();
}

/** A plain rendering of a provisioning summary value for a post, without falling back to `[object Object]`. */
function plain(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return value.map(plain).join(", ");
  if (value === null || value === undefined) return "";
  return JSON.stringify(value);
}

/** Text that ends a sentence: a period, an ellipsis, `?` or `!`, then any closing quotes, brackets, or emphasis. */
const SENTENCE_END = /[.…?!]["'”’»)\]}*_]*$/u;

/** Free text a post quotes as a sentence, trimmed, with a period unless it ends one already. */
function asSentence(text: string): string {
  const trimmed = text.trim();
  return SENTENCE_END.test(trimmed) ? trimmed : `${trimmed}.`;
}

/** A skill's one-line summary: its `description`, else the body's first plain line. */
function skillSummary(data: Record<string, unknown>, body: string): string {
  const description = data["description"];
  if (typeof description === "string" && description.trim().length > 0) {
    return description.trim();
  }
  return (
    body
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line.length > 0 && !line.startsWith("#")) ?? ""
  );
}

function memberToAgentInput(member: MemberProposal): AddAgentInput {
  return {
    name: member.name,
    role: member.role,
    cli: member.cli,
    ...(member.model === undefined ? {} : { model: member.model }),
    homeRunner: member.homeRunner,
    memberships: member.memberships,
    subscriptions: member.subscriptions,
    ...(member.seedInstructions === undefined ? {} : { seedInstructions: member.seedInstructions }),
  };
}

/** A stored stage from a planned one, built without undefined keys, which the YAML writer rejects. */
/** A `ghpr` project's pull requests are merged on GitHub, so its remote must be there. */
function assertLandsByPullRequest(
  effect: CompletionEffect,
  repo: string | null,
  where: string,
): void {
  if (effect === "ghpr" && githubRepository(repo) === null) {
    throw new BoardError(
      "VALIDATION",
      `${where} has ${repo === null ? "no remote" : `its remote at ${repo}, not on GitHub`}, so its tasks cannot land through pull requests (ghpr)`,
    );
  }
}

function stageFrom(planned: PlanStage, id: StageId): Stage {
  return {
    id,
    name: planned.name,
    ...(planned.role === undefined ? {} : { role: planned.role }),
    ...(planned.agent === undefined ? {} : { agent: planned.agent }),
    gate: planned.gate,
    holders: [],
  };
}

/** An existing stage as a plan edit restates it; its holders and any completion are kept. */
function restage(existing: Stage, edit: PlanEditStage): Stage {
  const { role: _role, agent: _agent, ...kept } = existing;
  return {
    ...kept,
    name: edit.name,
    gate: edit.gate,
    ...(edit.role === undefined ? {} : { role: edit.role }),
    ...(edit.agent === undefined ? {} : { agent: edit.agent }),
  };
}

/** A stage opened for another pass: its completion is cleared, its holders are kept. */
function reopenStage(stage: Stage): Stage {
  const { completedBy: _by, completedAt: _at, ...open } = stage;
  return open;
}

/**
 * What a plan edit does to gates, as phrases for the refusal: a gate added, removed, cleared,
 * reassigned, or moved. A gated stage moves when the set of kept stages before it changes.
 */
function gateChanges(before: readonly Stage[], after: readonly Stage[]): string[] {
  const changes: string[] = [];
  const beforeIds = new Set(before.map((stage) => stage.id));
  const afterById = new Map(after.map((stage) => [stage.id, stage]));
  for (const stage of after) {
    if (stage.gate && !beforeIds.has(stage.id)) {
      changes.push(`add the gated stage "${stage.name}"`);
    }
  }
  const keptBefore = before.filter((stage) => afterById.has(stage.id)).map((stage) => stage.id);
  const keptAfter = after.filter((stage) => beforeIds.has(stage.id)).map((stage) => stage.id);
  for (const stage of before) {
    const now = afterById.get(stage.id);
    if (!stage.gate) {
      if (now?.gate === true) {
        changes.push(`gate stage ${stage.id}`);
      }
      continue;
    }
    if (now === undefined) {
      changes.push(`remove the gated stage ${stage.id}`);
      continue;
    }
    if (!now.gate) {
      changes.push(`ungate stage ${stage.id}`);
    }
    if (now.role !== stage.role || now.agent !== stage.agent) {
      changes.push(`reassign the gated stage ${stage.id}`);
    }
    const priorBefore = keptBefore.slice(0, keptBefore.indexOf(stage.id));
    const priorAfter = new Set(keptAfter.slice(0, keptAfter.indexOf(stage.id)));
    if (priorBefore.length !== priorAfter.size || priorBefore.some((id) => !priorAfter.has(id))) {
      changes.push(`move the gated stage ${stage.id}`);
    }
  }
  return changes;
}

/** The messages asking the user something that no later post by the user has answered. */
function unanswered(messages: readonly Message[]): Message[] {
  let waiting: Message[] = [];
  for (const message of messages) {
    if (message.author === USER_NAME) {
      waiting = [];
    } else if (message.mentions.includes(USER_NAME)) {
      waiting.push(message);
    }
  }
  return waiting;
}

function snippetAround(text: string, query: string, radius = 80): string {
  const index = text.toLowerCase().indexOf(query.toLowerCase());
  if (index === -1) {
    return text
      .slice(0, radius * 2)
      .replace(/\s+/g, " ")
      .trim();
  }
  const start = Math.max(0, index - radius);
  const end = Math.min(text.length, index + query.length + radius);
  return text.slice(start, end).replace(/\s+/g, " ").trim();
}

/**
 * The board's single writer. Every mutation goes through one mutex in one process, validates its
 * input against the shared verb schemas, checks the actor's role charter, and appends an event.
 */
export class Board {
  readonly paths: BoardPaths;
  private readonly mutex = new Mutex();
  /** The turns in flight, which the server hosting them supplies; none until it does. */
  private turnsInFlight: () => readonly TurnInFlight[] = () => [];
  private imageSource: ImageSource | null = null;
  private imageSink: ImageSink | null = null;
  private readonly newId = monotonicFactory();
  private readonly events: EventLog;
  private readonly actionCounts = new Map<string, number | null>();
  private metricsIndex: Promise<MetricsIndex> | null = null;
  // The index the reads of threads, channels, and messages answer from once it is seeded, the seed
  // under way, and the writes made while it runs, which it takes once it has read the files.
  private reads: ReadIndex | null = null;
  private readsSeed: Promise<void> | null = null;
  private readsWaiting: ReadIndexWrite[] | null = null;
  // The citizens Prometheus's wake latency matches mentions with, once seeded, kept current by
  // every write of an agent's record.
  private mentionRoster: Map<string, MatchingCitizen> | null = null;
  // The tasks the metrics name, by id, each dropped as it is written; null for one not found.
  private readonly metricsTasks = new Map<string, Task | null>();
  private taskWrites = 0;
  private readonly leaseMs: number;
  private readonly now: () => Date;
  private readonly roleCache = new Map<Name, RoleCharter>();
  private readonly tokenIndex = new Map<string, Actor>();
  private readonly turnTokens = new Map<string, { actor: Actor; expiresAt: number }>();
  /** Runner token hashes to runner names. */
  private readonly runnerTokens = new Map<string, Name>();
  /** Sign-ins by token hash, each acting as the user until it expires. */
  private readonly signIns = new Map<
    string,
    { login: string; avatarUrl?: string | undefined; expiresAt: number }
  >();
  private readonly files = new FileTree();
  private readonly homes: HomeRepos;
  private readonly moves: MoveRepos;

  private constructor(dataDir: string, options: BoardOptions) {
    this.paths = new BoardPaths(dataDir);
    this.homes = new HomeRepos(path.join(this.paths.state(), "home-hooks"));
    this.moves = new MoveRepos(this.paths.moves());
    this.leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
    this.now = options.now ?? (() => new Date());
    this.events = new EventLog(this.paths.eventLog(), () => this.newId(), this.now, options.log);
  }

  /** Creates a society: channels, seed roles, and the user. Returns the user token once. */
  static async init(
    dataDir: string,
    input: InitInput,
    options: BoardOptions = {},
  ): Promise<{ board: Board; userToken: string }> {
    const board = new Board(dataDir, options);
    if (await exists(board.paths.societyFile())) {
      throw new BoardError("ALREADY_EXISTS", `a society already exists in ${dataDir}`);
    }
    await board.homes.installHooks();
    const userToken = await board.mutex.run(() => board.initialize(input));
    return { board, userToken };
  }

  static async open(dataDir: string, options: BoardOptions = {}): Promise<Board> {
    const board = new Board(dataDir, options);
    if (!(await exists(board.paths.societyFile()))) {
      throw new BoardError("NOT_FOUND", `no society found in ${dataDir}; run init first`);
    }
    await board.mutex.run(() => board.ensureSeedRoles());
    await board.mutex.run(() => board.applyAlignments());
    await board.loadTokenIndex();
    await board.loadRunnerTokens();
    await board.loadSignIns();
    await board.homes.installHooks();
    await board.moves.clear();
    return board;
  }

  /**
   * Applies each one-time alignment an existing society has not had yet, and remembers it, so a
   * member that later chooses otherwise keeps its choice. A new alignment is a name and a method in
   * this list; once every board has applied it, both are deleted.
   */
  private async applyAlignments(): Promise<void> {
    const alignments: readonly { name: string; apply: () => Promise<void> }[] = [
      // Whoever may show an image in a post may open one a post shows.
      { name: "image-reads-granted", apply: () => this.grantBeside("upload_image", "read_image") },
    ];
    const file = path.join(this.paths.state(), "alignments.json");
    const { applied } = (await exists(file))
      ? await readJson(file, AlignmentsSchema)
      : { applied: [] };
    const pending = alignments.filter(({ name }) => !applied.includes(name));
    if (pending.length === 0) {
      return;
    }
    for (const { apply } of pending) {
      await apply();
    }
    await writeJson(file, { applied: [...applied, ...pending.map(({ name }) => name)] });
  }

  /**
   * Grants `verb` once to every charter granting `beside`, the work roles' charters in practice;
   * seed roles have it from their seed.
   */
  private async grantBeside(beside: VerbName, verb: VerbName): Promise<void> {
    for (const charter of await this.listRoles()) {
      if (charter.verbs.includes(beside) && !charter.verbs.includes(verb)) {
        await this.writeRoleUnlocked(
          USER_NAME,
          { ...charter, verbs: [...charter.verbs, verb] },
          { verbsAdded: [verb] },
        );
      }
    }
  }

  /** Writes every missing seed charter and aligns the existing ones with their seed. */
  private async ensureSeedRoles(): Promise<void> {
    await ensureDir(this.paths.roles());
    await ensureDir(this.paths.members());
    await ensureDir(this.paths.societySkills());
    await ensureDir(this.paths.societyKnowledge());
    for (const charter of SEED_ROLES) {
      if (await exists(this.paths.role(charter.name))) {
        await this.alignSeedRole(charter);
        continue;
      }
      await writeMarkdown(
        this.paths.role(charter.name),
        charter,
        `# ${charter.name}\n\n${charter.purpose}\n`,
      );
      this.roleCache.set(charter.name, charter);
      await this.events.append("role.added", USER_NAME, {
        name: charter.name,
        replaced: false,
        verbs: charter.verbs,
        maxReplicas: charter.maxReplicas,
        backlogThreshold: charter.backlogThreshold,
        seeded: true,
      });
    }
  }

  /**
   * Verbs the seed grants and the copy lacks are added, and fields absent from the copy's file take
   * the seed's value rather than the schema default; fields the file sets stand. The user charter
   * is replaced by the seed in full.
   */
  private async alignSeedRole(seed: RoleCharter): Promise<void> {
    const file = this.paths.role(seed.name);
    const raw = await readMarkdown(file, z.record(z.string(), z.unknown()));
    const current = RoleCharterSchema.parse(raw.data);
    const verbsAdded = seed.verbs.filter((verb) => !current.verbs.includes(verb));
    // Keys the seed leaves unset are not aligned; the YAML writer refuses undefined values anyway.
    const fieldsAligned = RoleCharterSchema.keyof().options.filter((key) =>
      key === "verbs" || seed[key] === undefined
        ? false
        : seed.name === USER_ROLE
          ? JSON.stringify(seed[key]) !== JSON.stringify(current[key])
          : !(key in raw.data),
    );
    if (verbsAdded.length === 0 && fieldsAligned.length === 0) {
      return;
    }
    const charter = RoleCharterSchema.parse({
      ...current,
      ...Object.fromEntries(fieldsAligned.map((key) => [key, seed[key]])),
      verbs: [...current.verbs, ...verbsAdded],
    });
    await writeMarkdown(file, charter, `# ${charter.name}\n\n${charter.purpose}\n`);
    this.roleCache.set(charter.name, charter);
    await this.events.append("role.added", USER_NAME, {
      name: charter.name,
      replaced: true,
      verbs: charter.verbs,
      verbsAdded,
      fieldsAligned,
      maxReplicas: charter.maxReplicas,
      backlogThreshold: charter.backlogThreshold,
      seeded: true,
    });
    await this.refreshAgentRoles(charter);
  }

  // ---------------------------------------------------------------------------------------------
  // Identity and authorization
  // ---------------------------------------------------------------------------------------------

  /** Maps a bearer token to an actor, or null when unknown. Constant work per call after load. */
  resolveToken(token: string): Actor | null {
    const hash = hashToken(token);
    const persistent = this.tokenIndex.get(hash);
    if (persistent !== undefined) {
      return persistent;
    }
    const signIn = this.signIns.get(hash);
    if (signIn !== undefined) {
      if (signIn.expiresAt > this.now().getTime()) {
        return this.userActor();
      }
      this.signIns.delete(hash);
      return null;
    }
    const temporary = this.turnTokens.get(hash);
    if (temporary === undefined) {
      return null;
    }
    if (temporary.expiresAt <= this.now().getTime()) {
      this.turnTokens.delete(hash);
      return null;
    }
    return temporary.actor;
  }

  /**
   * A short-lived token for one turn, handed to the CLI by the runner. Only its hash is kept,
   * in memory, until it expires, so no raw agent token ever needs to exist at rest. The turn's
   * scope and conversation part, a thread's id or `#channel`, ride on the actor it resolves to, so
   * `read_inbox` reads that conversation's digest.
   */
  issueTurnToken(agent: Name, role: Name, ttlMs: number, scope?: Name, part?: string): string {
    const token = mintToken();
    const thread = threadOfPart(part);
    const channel = channelOfPart(part);
    const place = placeOfPart(part);
    this.turnTokens.set(hashToken(token), {
      actor: {
        name: agent,
        role,
        ...(scope === undefined ? {} : { scope }),
        ...(thread === undefined ? {} : { thread }),
        ...(channel === undefined ? {} : { channel }),
        ...(place === undefined ? {} : { place }),
      },
      expiresAt: this.now().getTime() + ttlMs,
    });
    return token;
  }

  /** Pushes a turn token's expiry out, for a resident session that keeps using it across turns. */
  extendTurnToken(token: string, ttlMs: number): boolean {
    const entry = this.turnTokens.get(hashToken(token));
    if (entry === undefined) {
      return false;
    }
    entry.expiresAt = this.now().getTime() + ttlMs;
    return true;
  }

  revokeTurnToken(token: string): void {
    this.turnTokens.delete(hashToken(token));
  }

  userActor(): Actor {
    return { name: USER_NAME, role: USER_ROLE };
  }

  /**
   * Signs the user in, as `login` on the identity provider, for `ttlMs`, and returns the sign-in's
   * token, shown once. Only its hash is kept, in `state/sign-ins.json`, so a sign-in outlives a
   * restart; it acts as the user, like the user's own token, until it expires or is signed out.
   */
  async signIn(login: string, ttlMs: number, avatarUrl?: string): Promise<string> {
    return this.mutex.run(async () => {
      const token = mintToken();
      const now = this.now().getTime();
      const record: SignInRecord = {
        tokenHash: hashToken(token),
        login,
        ...(avatarUrl === undefined ? {} : { avatarUrl }),
        createdAt: new Date(now).toISOString(),
        expiresAt: new Date(now + ttlMs).toISOString(),
      };
      const live = (await this.readSignIns()).filter((each) => Date.parse(each.expiresAt) > now);
      await writeJson(this.signInsFile(), { signIns: [...live, record] });
      this.signIns.set(record.tokenHash, {
        login,
        avatarUrl,
        expiresAt: Date.parse(record.expiresAt),
      });
      await this.events.append("user.signed_in", USER_NAME, { login });
      return token;
    });
  }

  /** Who a token signed in as, while its sign-in lasts; null for any other token. */
  signInOf(token: string): { login: string; avatarUrl?: string | undefined } | null {
    const signIn = this.signIns.get(hashToken(token));
    if (signIn === undefined || signIn.expiresAt <= this.now().getTime()) {
      return null;
    }
    return { login: signIn.login, avatarUrl: signIn.avatarUrl };
  }

  /** Ends the sign-in a token belongs to; false for a token that is no sign-in's. */
  async signOut(token: string): Promise<boolean> {
    const hash = hashToken(token);
    return this.mutex.run(async () => {
      const signIn = this.signIns.get(hash);
      if (signIn === undefined) {
        return false;
      }
      this.signIns.delete(hash);
      await writeJson(this.signInsFile(), {
        signIns: (await this.readSignIns()).filter((each) => each.tokenHash !== hash),
      });
      await this.events.append("user.signed_out", USER_NAME, { login: signIn.login });
      return true;
    });
  }

  /**
   * Issues the user a new token and revokes the old one, returning the new one, shown once: the way
   * back in when the token is lost. A server already running keeps the old token's hash in memory
   * until it restarts, since the admin CLI that calls this writes the data directory beside it.
   */
  async rotateUserToken(): Promise<string> {
    return this.mutex.run(async () => {
      const previous = await this.readAgent(USER_NAME);
      const token = mintToken();
      await this.updateAgent(USER_NAME, (agent) => ({ ...agent, tokenHash: hashToken(token) }));
      this.tokenIndex.delete(previous.tokenHash);
      this.tokenIndex.set(hashToken(token), this.userActor());
      await this.events.append("user.token_rotated", USER_NAME, {});
      return token;
    });
  }

  private signInsFile(): string {
    return path.join(this.paths.state(), "sign-ins.json");
  }

  private async readSignIns(): Promise<SignInRecord[]> {
    const file = this.signInsFile();
    return (await exists(file)) ? (await readJson(file, SignInsSchema)).signIns : [];
  }

  private async loadSignIns(): Promise<void> {
    this.signIns.clear();
    const now = this.now().getTime();
    for (const signIn of await this.readSignIns()) {
      const expiresAt = Date.parse(signIn.expiresAt);
      if (expiresAt > now) {
        this.signIns.set(signIn.tokenHash, {
          login: signIn.login,
          avatarUrl: signIn.avatarUrl,
          expiresAt,
        });
      }
    }
  }

  async actorFor(name: Name): Promise<Actor> {
    const agent = await this.readAgent(name);
    return { name: agent.name, role: agent.role };
  }

  private async authorize(actor: Actor, verb: VerbName): Promise<void> {
    if (actor.role === USER_ROLE) {
      return;
    }
    const charter = await this.readRole(actor.role);
    if (!charter.verbs.includes(verb)) {
      throw new BoardError("FORBIDDEN", `role ${actor.role} may not ${verb}`);
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Reads
  // ---------------------------------------------------------------------------------------------

  async society(): Promise<Society> {
    return (await readMarkdown(this.paths.societyFile(), SocietySchema)).data;
  }

  async listProjects(): Promise<Project[]> {
    const slugs = await listDirs(this.paths.projects());
    return Promise.all(slugs.map((slug) => this.readProject(slug)));
  }

  async readProject(slug: Name): Promise<Project> {
    const file = this.paths.projectFile(slug);
    if (!(await exists(file))) {
      throw new BoardError("NOT_FOUND", `project ${slug} not found`);
    }
    return (await readMarkdown(file, ProjectSchema)).data;
  }

  /** A project that still takes work: an archived one refuses posts, tasks, threads, members, and knowledge. */
  private async readActiveProject(slug: Name): Promise<Project> {
    const project = await this.readProject(slug);
    if (project.archived !== undefined) {
      throw new BoardError("INVALID_STATE", `project ${slug} is archived`);
    }
    return project;
  }

  async listAgents(): Promise<Agent[]> {
    const names = await listDirs(this.paths.agents());
    const agents: Agent[] = [];
    for (const name of names) {
      if (await exists(this.paths.agentFile(name))) {
        agents.push(await this.readAgent(name));
      }
    }
    return agents;
  }

  async readAgent(name: Name): Promise<Agent> {
    const file = this.paths.agentFile(name);
    if (!(await exists(file))) {
      throw new BoardError("NOT_FOUND", `agent ${name} not found`);
    }
    return readJson(file, AgentSchema);
  }

  async readRole(name: Name): Promise<RoleCharter> {
    const cached = this.roleCache.get(name);
    if (cached !== undefined) {
      return cached;
    }
    const file = this.paths.role(name);
    if (!(await exists(file))) {
      throw new BoardError("NOT_FOUND", `role ${name} not found`);
    }
    const charter = (await readMarkdown(file, RoleCharterSchema)).data;
    this.roleCache.set(name, charter);
    return charter;
  }

  async listRoles(): Promise<RoleCharter[]> {
    const files = await listFiles(this.paths.roles());
    return Promise.all(files.map((file) => this.readRole(file.replace(/\.md$/, ""))));
  }

  async listTasks(project: Name): Promise<Task[]> {
    await this.readProject(project);
    const files = await listFiles(this.paths.tasks(project));
    const tasks: Task[] = [];
    for (const file of files) {
      const doc = await readMarkdown(
        path.join(this.paths.tasks(project), file),
        TaskFrontmatterSchema,
      );
      tasks.push({ ...doc.data, body: doc.body });
    }
    return tasks;
  }

  async findTask(id: Ulid): Promise<TaskLocation> {
    // The read index knows which project's folder holds the task; the file says what it is.
    const held = this.reads?.taskProject(id);
    if (held !== undefined && (await exists(this.paths.task(held, id)))) {
      const file = this.paths.task(held, id);
      const doc = await readMarkdown(file, TaskFrontmatterSchema);
      return { project: held, file, task: { ...doc.data, body: doc.body } };
    }
    for (const project of await listDirs(this.paths.projects())) {
      const file = this.paths.task(project, id);
      if (await exists(file)) {
        const doc = await readMarkdown(file, TaskFrontmatterSchema);
        return { project, file, task: { ...doc.data, body: doc.body } };
      }
    }
    throw new BoardError("NOT_FOUND", `task ${id} not found`);
  }

  async listProposals(): Promise<Proposal[]> {
    const files = await listFiles(this.paths.proposals());
    const proposals: Proposal[] = [];
    for (const file of files) {
      const doc = await readMarkdown(
        path.join(this.paths.proposals(), file),
        ProposalFrontmatterSchema,
      );
      proposals.push({ ...doc.data, body: doc.body });
    }
    return proposals;
  }

  async readProposal(id: Ulid): Promise<Proposal> {
    const file = this.paths.proposal(id);
    if (!(await exists(file))) {
      throw new BoardError("NOT_FOUND", `proposal ${id} not found`);
    }
    const doc = await readMarkdown(file, ProposalFrontmatterSchema);
    return { ...doc.data, body: doc.body };
  }

  async readEvents(since: Ulid | null, limit?: number): Promise<BoardEvent[]> {
    return this.events.readSince(since, limit);
  }

  async latestEventId(): Promise<Ulid | null> {
    return this.events.lastId();
  }

  /** Calls `listener` after each event the board appends, until the returned function is called. */
  onEventAppended(listener: (event: BoardEvent) => void): () => void {
    return this.events.onAppend(listener);
  }

  /** The roster as projected: every citizen with identity, reach, availability, and profile. */
  async listMembers(): Promise<Member[]> {
    const members: Member[] = [];
    for (const file of await listFiles(this.paths.members())) {
      const doc = await readMarkdown(path.join(this.paths.members(), file), MemberSchema);
      members.push({ ...doc.data, profile: doc.body });
    }
    return members;
  }

  async readProfile(name: Name): Promise<string> {
    const file = this.paths.agentProfile(name);
    return (await exists(file)) ? (await readLooseMarkdown(file)).body : "";
  }

  /** The society's norms, the one knowledge topic every turn loads. Empty until the steward writes it. */
  async readSocietyNorms(): Promise<string> {
    const file = this.paths.societyKnowledgeFile("norms");
    return (await exists(file))
      ? (await readMarkdown(file, z.record(z.string(), z.unknown()))).body
      : "";
  }

  /** Knowledge topics of a project, or of the society when the project is null. */
  async listKnowledge(project: Name | null): Promise<Knowledge[]> {
    const dir =
      project === null ? this.paths.societyKnowledge() : this.paths.projectKnowledge(project);
    const topics: Knowledge[] = [];
    for (const file of await listFiles(dir)) {
      topics.push(await this.knowledgeAt(path.join(dir, file), project, file.replace(/\.md$/, "")));
    }
    return topics;
  }

  private knowledgeFile(project: Name | null, topic: Name): string {
    return project === null
      ? this.paths.societyKnowledgeFile(topic)
      : this.paths.projectKnowledgeFile(project, topic);
  }

  /**
   * Read loosely, as a dashboard is: a topic written before revisions counts as revision 0, and an
   * author or a time that does not parse is the board's at the file's mtime.
   */
  private async knowledgeAt(file: string, project: Name | null, topic: Name): Promise<Knowledge> {
    const { data, body } = await readLooseMarkdown(file);
    const revision = z.number().int().min(0).safeParse(data["revision"]);
    const updatedBy = NameSchema.safeParse(data["updatedBy"]);
    const updatedAt = IsoDateTimeSchema.safeParse(data["updatedAt"]);
    return {
      topic,
      project,
      revision: revision.success ? revision.data : 0,
      updatedBy: updatedBy.success ? updatedBy.data : SYSTEM_ACTOR.name,
      updatedAt: updatedAt.success ? updatedAt.data : (await stat(file)).mtime.toISOString(),
      body,
    };
  }

  /** The highest revision among a topic's removed copies, 0 when it has none. */
  private async removedRevision(project: Name | null, topic: Name): Promise<number> {
    const aside = this.paths.removedKnowledge(project ?? SOCIETY_SCOPE);
    let highest = 0;
    // Names hold no dots, so the prefix matches this topic's copies alone.
    for (const file of (await listFiles(aside)).filter((name) => name.startsWith(`${topic}.`))) {
      const copy = await this.knowledgeAt(path.join(aside, file), project, topic);
      highest = Math.max(highest, copy.revision);
    }
    return highest;
  }

  /** Skills promoted to the society: every citizen may read them. */
  async listSocietySkills(): Promise<Skill[]> {
    return this.listSkillsIn(this.paths.societySkills(), "society");
  }

  /** A citizen's own skills, procedural memory it wrote itself. */
  async listAgentSkills(name: Name): Promise<Skill[]> {
    return this.listSkillsIn(this.paths.agentSkills(name), "own");
  }

  private async listSkillsIn(dir: string, scope: Skill["scope"]): Promise<Skill[]> {
    const skills: Skill[] = [];
    for (const entry of await listDirs(dir)) {
      const file = path.join(dir, entry, "SKILL.md");
      if (!(await exists(file))) {
        continue;
      }
      const name = NameSchema.safeParse(entry);
      if (!name.success) {
        continue;
      }
      const doc = await readLooseMarkdown(file);
      skills.push({
        name: name.data,
        // The index is where its writer sees that the file needs fixing.
        summary:
          doc.error === null
            ? skillSummary(doc.data, doc.body)
            : `its frontmatter does not parse (${doc.error}), so fix the file`,
        scope,
        path: file,
      });
    }
    return skills;
  }

  async isPaused(): Promise<boolean> {
    const file = this.paths.pausedFile();
    if (!(await exists(file))) {
      return false;
    }
    return (await readJson(file, PausedSchema)).paused;
  }

  /**
   * Every channel, the society's first, with how many messages it holds and its newest one; each
   * place's archived channels follow its open ones.
   */
  async listChannels(): Promise<ChannelSummary[]> {
    const summaries: ChannelSummary[] = [];
    const society = await this.society();
    const places: Array<{
      project: Name | null;
      names: readonly Name[];
      archived: readonly ArchivedChannel[];
    }> = [
      { project: null, names: society.channels, archived: society.archivedChannels },
      ...(await this.listProjects()).map((project) => ({
        project: project.slug,
        names: project.channels,
        archived: project.archivedChannels,
      })),
    ];
    for (const { project, names, archived } of places) {
      const entries = [
        ...names.map((name) => ({ name, archived: undefined })),
        ...archived.map((each) => ({ name: each.name, archived: each })),
      ];
      for (const entry of entries) {
        const ref = channelRef(project, entry.name);
        const { count, last } = await this.folderSummary(this.paths.channelDir(ref));
        summaries.push({
          ref,
          project,
          name: entry.name,
          messages: count,
          lastMessageId: last,
          lastAt: last === null ? null : new Date(decodeTime(last)).toISOString(),
          ...(entry.archived === undefined ? {} : { archived: entry.archived }),
        });
      }
    }
    return summaries;
  }

  /** Every message in a channel, oldest first. Thread messages are listed with `listThread`. */
  async listChannel(ref: ChannelRef, limit = 200): Promise<Message[]> {
    await this.assertChannelExists(ref);
    const messages = await this.readMessagesIn(this.paths.channelDir(ref), null);
    return messages.slice(-limit);
  }

  /** A thread's messages, oldest first. */
  async listThread(id: Ulid): Promise<Message[]> {
    const { threads } = await this.findThread(id);
    return this.readMessagesIn(this.paths.threadMessages(threads, id), null);
  }

  async readThread(id: Ulid): Promise<Thread> {
    return (await this.findThread(id)).thread;
  }

  /** Whether a message is the first of its thread, as an ask is (`isAsk`). */
  async opensThread(message: { id: Ulid; thread?: Ulid | undefined }): Promise<boolean> {
    return (
      message.thread !== undefined && (await this.firstInThread(message.thread)) === message.id
    );
  }

  /**
   * Where each of the messages named is and who wrote it, for text that names them by id; an id
   * that names no message is left out. Message files start with their ids, so only the files
   * asked for are read.
   */
  async findMessages(ids: readonly Ulid[]): Promise<MessageRef[]> {
    const reads = this.reads;
    if (reads !== null) {
      return [...new Set(ids)].toSorted().flatMap((id) => {
        const message = reads.message(id);
        return message === undefined ? [] : [MessageRefSchema.parse(message)];
      });
    }
    const wanted = new Set(ids);
    const found: MessageRef[] = [];
    for await (const dir of this.messageDirs()) {
      for (const file of await listFiles(dir)) {
        if (!wanted.delete(file.slice(0, 26))) {
          continue;
        }
        const { data } = await readMarkdown(path.join(dir, file), MessageFrontmatterSchema);
        found.push(MessageRefSchema.parse(data));
      }
      if (wanted.size === 0) {
        break;
      }
    }
    return found.toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  /**
   * What citizens have asked the user and the user has not answered, oldest first: every message
   * by someone else that mentions the user, in an open thread or a channel the society or an
   * unarchived project still has, with no later post by the user in the same thread, or the same channel for
   * a channel post. Derived, never stored, like everything else that waits on the user.
   */
  async listRequests(): Promise<UserRequest[]> {
    const requests: UserRequest[] = [];
    const refs = [
      ...(await this.society()).channels.map((name) => channelRef(null, name)),
      ...(await this.listProjects())
        .filter((project) => project.archived === undefined)
        .flatMap((project) => project.channels.map((name) => channelRef(project.slug, name))),
    ];
    for (const ref of refs) {
      const messages = await this.readMessagesIn(this.paths.channelDir(ref), null);
      for (const message of unanswered(messages)) {
        requests.push({ message, thread: null });
      }
    }
    for (const threads of await this.threadScopes()) {
      for (const thread of await this.threadRecordsIn(threads)) {
        if (thread.state !== "open") {
          continue;
        }
        const messages = await this.readMessagesIn(
          this.paths.threadMessages(threads, thread.id),
          null,
        );
        for (const message of unanswered(messages)) {
          requests.push({ message, thread });
        }
      }
    }
    return requests.toSorted((a, b) =>
      a.message.id < b.message.id ? -1 : a.message.id > b.message.id ? 1 : 0,
    );
  }

  /** Whether `author` has mentioned `name` in any message posted at or after `since`, an ISO time. */
  async hasMentioned(author: Name, name: Name, since: string): Promise<boolean> {
    for await (const message of this.messagesBetween(null)) {
      if (message.author === author && message.ts >= since && message.mentions.includes(name)) {
        return true;
      }
    }
    return false;
  }

  /** Every thread record with its message count and newest message, the society's first. */
  async listThreads(): Promise<ThreadSummary[]> {
    const all: ThreadSummary[] = [];
    for (const threads of await this.threadScopes()) {
      for (const thread of await this.threadRecordsIn(threads)) {
        const { count, last, lastAuthor } = await this.folderSummary(
          this.paths.threadMessages(threads, thread.id),
        );
        all.push({ ...thread, messages: count, lastMessageId: last, lastAuthor });
      }
    }
    return all;
  }

  /** The thread records filed in one scope's folder of threads, in id order. */
  private async threadRecordsIn(threads: string): Promise<Thread[]> {
    if (this.reads !== null) {
      return this.reads.threadsIn(threads);
    }
    const records: Thread[] = [];
    for (const file of await listFiles(threads)) {
      const doc = await readMarkdown(path.join(threads, file), ThreadFrontmatterSchema);
      records.push({ ...doc.data, body: doc.body });
    }
    return records;
  }

  /** How many messages a folder holds, and its newest one's id and author. */
  private async folderSummary(
    dir: string,
  ): Promise<{ count: number; last: Ulid | null; lastAuthor: Name | null }> {
    if (this.reads !== null) {
      const { count, newest } = this.reads.summary(dir);
      return { count, last: newest?.id ?? null, lastAuthor: newest?.author ?? null };
    }
    // A message's file is `<id>-<author>.md`, so the newest one's author needs no read.
    const files = await listFiles(dir);
    const last = files.at(-1);
    return {
      count: files.length,
      last: last?.slice(0, 26) ?? null,
      lastAuthor: last === undefined ? null : authorOfFile(last),
    };
  }

  // ---------------------------------------------------------------------------------------------
  // Administration (user and steward)
  // ---------------------------------------------------------------------------------------------

  async addProject(actor: Actor, input: AddProjectInput): Promise<Project> {
    this.assertAdmin(actor);
    return this.mutex.run(() => this.createProjectUnlocked(actor.name, input));
  }

  private async createProjectUnlocked(by: Name, input: AddProjectInput): Promise<Project> {
    if (input.slug === SOCIETY_SCOPE) {
      throw new BoardError("VALIDATION", `${SOCIETY_SCOPE} is the society scope, not a project`);
    }
    const file = this.paths.projectFile(input.slug);
    if (await exists(file)) {
      throw new BoardError("ALREADY_EXISTS", `project ${input.slug} already exists`);
    }
    assertLandsByPullRequest(input.onDone ?? "none", input.repo ?? null, `project ${input.slug}`);
    const project: Project = ProjectSchema.parse({
      slug: input.slug,
      name: input.name ?? input.slug,
      repo: input.repo ?? null,
      defaultBranch: input.defaultBranch ?? "main",
      channels: [...(input.channels ?? PROJECT_DEFAULT_CHANNELS)],
      members: [],
      approvers: [USER_NAME],
      requiredCapabilities: [...(input.requiredCapabilities ?? [])],
      createdAt: this.now().toISOString(),
      onDone: input.onDone ?? "none",
    });
    await writeMarkdown(file, project, `# ${project.name}\n`);
    for (const channel of project.channels) {
      await ensureDir(this.paths.projectChannel(project.slug, channel));
    }
    await ensureDir(this.paths.tasks(project.slug));
    await ensureDir(this.paths.threads(project.slug));
    await ensureDir(this.paths.projectKnowledge(project.slug));
    await writeMarkdown(
      this.paths.dashboard(project.slug),
      { project: project.slug, revision: 0, updatedAt: this.now().toISOString() },
      `# ${project.name} dashboard\n\n${DASHBOARD_LINE}\n`,
    );
    await this.updateAgent(USER_NAME, (user) => ({
      ...user,
      memberships: [...new Set([...user.memberships, project.slug])],
    }));
    await this.refreshMember(USER_NAME);
    await this.events.append("project.added", by, {
      slug: project.slug,
      name: project.name,
    });
    return project;
  }

  /** Adds a member. Returns the bearer token once; only its hash is stored. */
  async addAgent(actor: Actor, input: AddAgentInput): Promise<{ agent: Agent; token: string }> {
    this.assertAdmin(actor);
    return this.mutex.run(async () => {
      await this.validateAddAgent(input);
      return this.addAgentUnlocked(actor.name, input, {});
    });
  }

  /** Retires a member: no more wakes, claims released, token revoked, sessions archived. */
  async retireAgent(actor: Actor, input: RetireAgentInput): Promise<Agent> {
    this.assertUser(actor, "only the user may retire a member");
    return this.mutex.run(async () => {
      await this.validateRetire(input.name);
      return (await this.retireUnlocked(actor.name, input.name, input.reason, {})).agent;
    });
  }

  /** Writes a role charter directly, bypassing a role proposal. User only. */
  async setRoleCharter(actor: Actor, charter: RoleCharterInput): Promise<RoleCharter> {
    this.assertUser(actor, "only the user may write a role charter directly");
    const parsed = RoleCharterSchema.parse(charter);
    return this.mutex.run(async () => {
      await this.validateRole(parsed);
      return (await this.writeRoleUnlocked(actor.name, parsed, {})).charter;
    });
  }

  /** Opens a channel in a project or the society for a workstream, such as a release's tasks. */
  async createChannel(actor: Actor, input: VerbInput<"create_channel">): Promise<ChannelRef> {
    const args = VerbInputs.create_channel.parse(input);
    await this.authorize(actor, "create_channel");
    return this.mutex.run(async () => {
      await this.validateAddChannel(args);
      return this.addChannelUnlocked(actor.name, args, {}, actor.name);
    });
  }

  /** Archives a channel whose workstream is done; refused while a task filed there is in play. */
  async archiveChannel(
    actor: Actor,
    input: VerbInput<"archive_channel">,
  ): Promise<ArchivedChannel> {
    const args = VerbInputs.archive_channel.parse(input);
    await this.authorize(actor, "archive_channel");
    return this.mutex.run(() => this.archiveChannelUnlocked(actor, args.channel, args.reason));
  }

  /** Adds a channel to a project or to the society. Also what an approved channel proposal executes. */
  async addChannel(actor: Actor, input: AddChannelInput): Promise<ChannelRef> {
    this.assertAdmin(actor);
    return this.mutex.run(async () => {
      await this.validateAddChannel(input);
      return this.addChannelUnlocked(actor.name, input, {}, actor.name);
    });
  }

  /**
   * Adds one member of an existing role to a project, cloned from the newest active member of the
   * role, preferring one on that project. The caller enforces the charter's replica cap.
   */
  async addReplica(actor: Actor, input: AddReplicaInput): Promise<Agent> {
    this.assertAdmin(actor);
    return this.mutex.run(async () => {
      await this.readProject(input.project);
      await this.readRole(input.role);
      const candidates = (await this.listAgents())
        .filter(
          (agent): agent is Agent & { cli: CliKind } =>
            agent.status === "active" && agent.cli !== null && agent.role === input.role,
        )
        .toSorted((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
      const template =
        candidates.find((agent) => agent.memberships.includes(input.project)) ?? candidates[0];
      if (template === undefined) {
        throw new BoardError("NOT_FOUND", `no active ${input.role} exists to replicate`);
      }
      const base = template.name.replace(/-\d+$/, "");
      let index = 2;
      while (await exists(this.paths.agentFile(`${base}-${index}`))) {
        index += 1;
      }
      const { agent } = await this.addAgentUnlocked(
        actor.name,
        {
          name: NameSchema.parse(`${base}-${index}`),
          role: template.role,
          cli: template.cli,
          ...(template.model === undefined ? {} : { model: template.model }),
          ...(template.homeRunner === undefined ? {} : { homeRunner: template.homeRunner }),
          memberships: [input.project],
        },
        { scaledFrom: template.name },
      );
      return agent;
    });
  }

  /**
   * Records a runner's connection state and what it offers. A change of state is an operations
   * signal. With a `signal`, nothing is written once it has aborted, checked under the lock, so a
   * write already under way when it aborts lands before any write queued after it: the hub's way
   * to drop a hello a later one from the runner has replaced.
   */
  async markRunner(
    name: Name,
    patch: RunnerPatch,
    options: { readonly signal?: AbortSignal | undefined } = {},
  ): Promise<Runner> {
    return this.mutex.run(async () => {
      options.signal?.throwIfAborted();
      const file = this.paths.runner(name);
      if (!(await exists(file))) {
        throw new BoardError("NOT_FOUND", `runner ${name} not found`);
      }
      const doc = await readMarkdown(file, RunnerSchema);
      const {
        gitIdentityMissing: reported,
        cliGaps: gapsReported,
        sync: syncing,
        ...rest
      } = doc.data;
      const gitIdentityMissing =
        patch.gitIdentityMissing === undefined ? reported : (patch.gitIdentityMissing ?? undefined);
      const cliGaps = patch.cliGaps === undefined ? gapsReported : (patch.cliGaps ?? undefined);
      const sync = patch.sync === undefined ? syncing : (patch.sync ?? undefined);
      const next: Runner = RunnerSchema.parse({
        ...rest,
        ...(sync === undefined ? {} : { sync }),
        ...(gitIdentityMissing === undefined
          ? {}
          : { gitIdentityMissing: [...gitIdentityMissing] }),
        ...(cliGaps === undefined ? {} : { cliGaps: { ...cliGaps } }),
        ...(patch.status === undefined ? {} : { status: patch.status }),
        ...(patch.os === undefined ? {} : { os: patch.os }),
        ...(patch.clis === undefined ? {} : { clis: [...patch.clis] }),
        ...(patch.capabilities === undefined ? {} : { capabilities: [...patch.capabilities] }),
        ...(patch.version === undefined ? {} : { version: patch.version }),
        lastSeen: this.now().toISOString(),
      });
      await writeMarkdown(file, next, doc.body);
      await this.events.append("runner.changed", SYSTEM_ACTOR.name, {
        name,
        status: next.status,
        clis: next.clis,
        capabilities: next.capabilities,
      });
      if (doc.data.status !== next.status) {
        const clis = next.clis.length === 0 ? "" : ` with ${next.clis.join(", ")}`;
        const capabilities =
          next.capabilities.length === 0 ? "" : ` and capabilities ${next.capabilities.join(", ")}`;
        await this.publishSignalUnlocked({
          kind: "runner",
          key: `runner:${name}`,
          summary: `runner ${name} is ${next.status}${clis}${capabilities}`,
          value: next.status === "connected" ? 1 : 0,
        });
      }
      return next;
    });
  }

  /**
   * Records how far a runner's board sync has come, as the runner reported it, over the sync its
   * hello started. The record is written on every report, which the interface reads again while a
   * sync runs; `runner.synced` is appended once it is done, which lifts the hold on its turns.
   * With a `signal`, nothing is written once it has aborted, checked under the lock, as
   * `markRunner` checks it.
   */
  async recordRunnerSync(
    name: Name,
    report: RunnerSyncProgress & { readonly retryInMs?: number | undefined },
    options: { readonly signal?: AbortSignal | undefined } = {},
  ): Promise<Runner> {
    return this.mutex.run(async () => {
      options.signal?.throwIfAborted();
      const file = this.paths.runner(name);
      if (!(await exists(file))) {
        throw new BoardError("NOT_FOUND", `runner ${name} not found`);
      }
      const doc = await readMarkdown(file, RunnerSchema);
      const now = this.now();
      const { retryInMs, ...progress } = report;
      const startedAt = doc.data.sync?.startedAt ?? now.toISOString();
      const done = progress.phase === "done";
      const sync: RunnerSync = RunnerSyncSchema.parse({
        ...progress,
        startedAt,
        updatedAt: now.toISOString(),
        ...(retryInMs === undefined || done
          ? {}
          : { nextTryAt: new Date(now.getTime() + retryInMs).toISOString() }),
        ...(done ? { finishedAt: now.toISOString() } : {}),
      });
      const next: Runner = RunnerSchema.parse({ ...doc.data, sync });
      await writeMarkdown(file, next, doc.body);
      if (done && doc.data.sync?.phase !== "done") {
        await this.events.append("runner.synced", SYSTEM_ACTOR.name, {
          name,
          files: sync.files,
          bytes: sync.bytes,
          attempts: sync.attempt,
          ms: now.getTime() - Date.parse(startedAt),
        });
      }
      return next;
    });
  }

  /**
   * Records a CLI's plan quota as a runner reported it, from a turn's stream or a read, merged over
   * what the record held. The record is written on every report, so it says when the numbers were
   * last seen; `runner.quota` is appended only when what a reader would see changes, since every
   * turn reports.
   */
  async recordQuota(name: Name, cli: CliKind, quota: CliQuota): Promise<Runner> {
    return this.mutex.run(async () => {
      const file = this.paths.runner(name);
      if (!(await exists(file))) {
        throw new BoardError("NOT_FOUND", `runner ${name} not found`);
      }
      const doc = await readMarkdown(file, RunnerSchema);
      const previous = doc.data.quotas?.[cli];
      const merged = mergeQuota(previous, quota);
      const next: Runner = RunnerSchema.parse({
        ...doc.data,
        quotas: { ...doc.data.quotas, [cli]: merged },
      });
      await writeMarkdown(file, next, doc.body);
      if (quotaChanged(previous, merged)) {
        await this.events.append("runner.quota", SYSTEM_ACTOR.name, {
          name,
          cli,
          status: merged.status,
        });
      }
      return next;
    });
  }

  /**
   * Pauses or resumes a runner, the user's alone: the whole runner, or with `cli` that CLI on it
   * alone, each apart from the other. While either holds, no turn it covers starts there; their
   * wakes wait in the scheduler's queue, and a turn under way finishes. Pausing what is paused, or
   * resuming what is not, changes nothing and logs nothing.
   */
  async setRunnerPaused(
    actor: Actor,
    name: Name,
    change: { paused: boolean; cli?: CliKind | undefined },
  ): Promise<Runner> {
    this.assertUser(actor, "only the user may pause or resume a runner");
    const cli = change.cli === undefined ? undefined : CliKindSchema.parse(change.cli);
    return this.mutex.run(async () => {
      const file = this.paths.runner(name);
      if (!(await exists(file))) {
        throw new BoardError("NOT_FOUND", `runner ${name} not found`);
      }
      const doc = await readMarkdown(file, RunnerSchema);
      const { paused, pausedClis, ...rest } = doc.data;
      // A pause the runner could not show, and no turn would meet; a resume still clears one.
      if (cli !== undefined && change.paused && !doc.data.clis.includes(cli)) {
        throw new BoardError("INVALID_STATE", `runner ${name} has no ${cli} to pause`);
      }
      const current = cli === undefined ? paused : pausedClis?.[cli];
      if ((current !== undefined) === change.paused) {
        return doc.data;
      }
      const pause = change.paused ? { at: this.now().toISOString(), by: actor.name } : undefined;
      const clis = cli === undefined ? { ...pausedClis } : { ...pausedClis, [cli]: pause };
      const kept = Object.entries(clis).filter(([, each]) => each !== undefined);
      const whole = cli === undefined ? pause : paused;
      const next: Runner = RunnerSchema.parse({
        ...rest,
        ...(whole === undefined ? {} : { paused: whole }),
        ...(kept.length === 0 ? {} : { pausedClis: Object.fromEntries(kept) }),
      });
      await writeMarkdown(file, next, doc.body);
      await this.events.append(change.paused ? "runner.paused" : "runner.resumed", actor.name, {
        name,
        ...(cli === undefined ? {} : { cli }),
      });
      return next;
    });
  }

  /**
   * Logs an operations signal as an `ops.signal` event. No channel carries it: the scheduler wakes
   * its readers from the event, the runner lists it in their prompts, and the interface's log shows
   * it to the user.
   */
  async publishSignal(signal: OpsSignal): Promise<BoardEvent> {
    return this.mutex.run(() => this.publishSignalUnlocked(signal));
  }

  /**
   * The newest `limit` operations signals, oldest first: from the metrics index once this process
   * has one, waiting for a seed under way, so a reader's prompt on the server, which seeds it at
   * its start, reads no log; from the event log otherwise, as for the admin CLI, which opens the
   * board for one command and would read every older turn's transcript to seed it. A seed that
   * fails leaves this answer to the log until one succeeds.
   */
  async listSignals(limit = 100): Promise<SignalRecord[]> {
    const index = await this.metricsIndex?.catch(() => null);
    if (index !== undefined && index !== null) {
      return index.signals(limit);
    }
    const events = await this.events.readSince(null, Number.MAX_SAFE_INTEGER);
    return signalsIn(events, limit);
  }

  /**
   * A citizen's newest `limit` finished turns, oldest first, as `turnHistoryIn` lists them from
   * the event log. Once this process has a metrics index, waiting for a seed under way, the index
   * names the ends and only their lines are read, so an ask costs its own entries, not the log;
   * otherwise, as for the admin CLI, or when the log no longer holds a line the index kept, the
   * whole log is read. Like `listSignals`, it never starts a seed.
   */
  async listTurns(agent: Name, limit = 50): Promise<TurnHistoryEntry[]> {
    const index = await this.metricsIndex?.catch(() => null);
    if (index !== undefined && index !== null) {
      const entries = await entriesOf(agent, index.turnEnds(agent, limit), (ids) =>
        this.events.readIds(ids),
      );
      if (entries !== null) {
        return entries;
      }
    }
    const events = await this.events.readSince(null, Number.MAX_SAFE_INTEGER);
    return turnHistoryIn(events, agent, limit);
  }

  async setPaused(actor: Actor, paused: boolean): Promise<void> {
    if (actor.role !== USER_ROLE) {
      throw new BoardError("FORBIDDEN", "only the user may pause or resume the society");
    }
    await this.mutex.run(async () => {
      await writeJson(this.paths.pausedFile(), { paused });
      await this.events.append("paused.changed", actor.name, { paused });
    });
  }

  /** Sets the society's time zone, the user's alone: crons that name none are read in it. */
  async setTimezone(actor: Actor, zone: string): Promise<Society> {
    this.assertUser(actor, "only the user sets the society's time zone");
    const timezone = TimeZoneSchema.parse(zone);
    return this.mutex.run(async () => {
      const doc = await readMarkdown(this.paths.societyFile(), SocietySchema);
      const society: Society = { ...doc.data, timezone };
      await writeMarkdown(this.paths.societyFile(), society, doc.body);
      await this.events.append("society.configured", actor.name, {
        timezone,
        previousTimezone: doc.data.timezone,
      });
      return society;
    });
  }

  /**
   * Releases every claim whose lease has expired, but for a holder's that its own cron in the
   * task's thread keeps (`keptLease`). Called by the scheduler on its tick.
   */
  async expireLeases(): Promise<Task[]> {
    return this.mutex.run(async () => {
      const expired: Task[] = [];
      const now = this.now();
      let crons: readonly Cron[] | undefined;
      let runners: readonly Runner[] | undefined;
      for (const project of await listDirs(this.paths.projects())) {
        let place: Project | undefined;
        for (const task of await this.listTasks(project)) {
          if (task.status !== "claimed") {
            continue;
          }
          crons ??= await this.listCrons();
          runners ??= await this.listRunners();
          place ??= await this.readProject(project);
          const kept = latestLease(
            this.keptLease(task, crons, now),
            await this.pausedLease(task, runners, place.runner, now),
          );
          if (kept !== null) {
            await this.writeTask(project, { ...task, leaseExpiresAt: kept });
            continue;
          }
          if (this.leaseExpired(task, now)) {
            const released = await this.writeTask(project, {
              ...task,
              status: "open",
              claimedBy: undefined,
              leaseExpiresAt: undefined,
              stageSince: now.toISOString(),
              updatedAt: now.toISOString(),
            });
            await this.events.append("lease.expired", task.claimedBy ?? USER_NAME, {
              taskId: task.id,
              project,
              stage: task.stage,
            });
            if (task.claimedBy !== undefined) {
              await this.refreshMember(task.claimedBy);
            }
            expired.push(released);
          }
        }
      }
      return expired;
    });
  }

  // ---------------------------------------------------------------------------------------------
  // Verbs
  // ---------------------------------------------------------------------------------------------

  async postMessage(actor: Actor, input: VerbInput<"post_message">): Promise<Message> {
    const args = VerbInputs.post_message.parse(input);
    await this.authorize(actor, "post_message");
    return this.mutex.run(async () => {
      const keyed =
        args.idempotency_key === undefined ? {} : { idempotencyKey: args.idempotency_key };
      if (args.thread_id !== undefined) {
        return this.appendThreadMessage(actor.name, args.thread_id, args.body, {
          channel: args.channel,
          ...keyed,
        });
      }
      if (args.channel === undefined) {
        throw new BoardError("VALIDATION", "a message needs a channel, or a thread_id");
      }
      return this.appendMessage(actor.name, args.channel, args.body, undefined, keyed);
    });
  }

  /**
   * The post `author` already stored in `dir` with `key`, among its latest `IDEMPOTENCY_LOOKBACK`
   * there, or null. A post sent again with its key is answered with it and writes nothing; the key
   * sent with another body is refused, since a client makes a new key when its text changes.
   */
  private async keyedPost(
    dir: string,
    author: Name,
    key: string,
    body: string,
  ): Promise<Message | null> {
    // A message's file is `<id>-<author>.md`, so the author's own are found by name.
    const own = (await listFiles(dir))
      .filter((file) => authorOfFile(file) === author)
      .slice(-IDEMPOTENCY_LOOKBACK);
    // Read at once, and only a file whose text holds the key is parsed: under the write lock, the
    // look costs about what one read does.
    const texts = await Promise.all(own.map((file) => readFile(path.join(dir, file), "utf8")));
    for (let at = own.length - 1; at >= 0; at -= 1) {
      const file = own[at];
      if (file === undefined || texts[at]?.includes(key) !== true) {
        continue;
      }
      const doc = await readMarkdown(path.join(dir, file), MessageFrontmatterSchema);
      if (doc.data.idempotencyKey !== key) {
        continue;
      }
      if (doc.body.trim() !== body.trim()) {
        throw new BoardError(
          "ALREADY_EXISTS",
          `idempotency key ${key} was sent with another message, ${doc.data.id}`,
        );
      }
      return { ...doc.data, body: doc.body };
    }
    return null;
  }

  /**
   * The reader's digest: messages newer than its cursor that mention it, sit in a channel it
   * follows, or belong to a thread it takes part in. A turn reads its own conversation's: a
   * thread's carries every message of the thread, the home conversation the scope's channel
   * messages, each filed where `wakeScope` would wake the reader for it, so no two turns of one
   * citizen read the same message; a reader with no scope, such as the admin CLI, reads them all.
   * Agents reach it through the `read_inbox` verb, whose turn token names the conversation.
   */
  async readDigest(actor: Actor, input: VerbInput<"read_inbox"> = {}): Promise<DigestResult> {
    const args = VerbInputs.read_inbox.parse(input);
    await this.authorize(actor, "read_inbox");
    const { cursors: stored, upto } = await this.digestSnapshot(actor.name);
    const from: Cursors =
      args.since_cursor === undefined ? stored : { ...NO_CURSORS, digest: args.since_cursor };
    const conversation =
      actor.scope === undefined
        ? undefined
        : { scope: actor.scope, part: conversationPart(actor) ?? null };
    const filed = (await this.digestSince(actor, from, upto, conversation)).slice(0, args.limit);
    if (args.advance) {
      await this.mutex.run(() => this.advanceCursors(actor.name, filed));
    }
    const last = filed.at(-1)?.message.id;
    const cursor =
      last ??
      (conversation === undefined
        ? from.digest
        : cursorOf(from, conversation.scope, conversation.part));
    return { messages: filed.map((entry) => entry.message), cursor };
  }

  /**
   * The newest top-level posts in a scope's `general` that the citizen's home conversation there
   * has read already: what its digest carried, at or before the conversation's cursor, posted since
   * `since`, at most `limit`, oldest first. Knowledge notices are left out, which the turn's
   * knowledge list names, and so are the news a work role reads at home and an archived place's
   * posts, which the home files from the archive on but read, if at all, in that place's own
   * conversation. A home whose session started afresh has none of them in its context, so the turn
   * host shows them; nothing here moves a cursor.
   */
  async readRecentlyRead(
    actor: Actor & { readonly scope: Name },
    options: { readonly since: Date; readonly limit: number },
  ): Promise<Message[]> {
    const { cursors } = await this.digestSnapshot(actor.name);
    const read = cursorOf(cursors, actor.scope);
    // The scan starts at the lowest id a message written at `since` can carry. Ids take the wall
    // clock's time and a post's `ts` the board's, so the window itself is held to `ts`.
    const since = options.since.getTime();
    const after = `${encodeTime(since, 10)}${"0".repeat(16)}`;
    if (read === null || read <= after) {
      return [];
    }
    // The home's digest as it was when its cursor stood at `since`, up to where it stands now.
    const from: Cursors = {
      ...NO_CURSORS,
      digest: after,
      scopes: { [actor.scope]: after },
      news: after,
    };
    const general = channelRef(actor.scope === SOCIETY_SCOPE ? null : actor.scope, "general");
    const filed = await this.digestSince(actor, from, read, { scope: actor.scope, part: null });
    return filed
      .filter(
        (entry) =>
          entry.news !== true &&
          entry.message.channel === general &&
          entry.message.notice?.kind !== "knowledge" &&
          Date.parse(entry.message.ts) >= since,
      )
      .map((entry) => entry.message)
      .slice(-options.limit);
  }

  /**
   * How many unread digest messages a member has in each conversation: a scope's home, for its
   * general channel, one of its other channels, one of its threads, or, in the society scope, a
   * project's channels. The heartbeat asks, so that it wakes a member where its unread
   * messages are and nowhere else. Society channels count only for a member woken in the society
   * scope; a project member reads them at its next turn. Some posts are in the digest but not
   * counted, and are read when the member wakes for something else: a task step's, which wakes
   * whoever it hands work to; the board's own, operations signals and landing announcements, whose
   * signals that call for action wake their readers directly; and a knowledge topic's notice, which
   * asks nothing of anyone. In a task's thread a post counts only for whoever the current stage is
   * for, its holder or, while nobody holds it, a member who may take it, and for the task's creator
   * when it mentions the user, so the creator can put a wait on the user in; a post that asks the
   * reader counts wherever it is. A closed thread counts for nothing: its conversation has ended,
   * and a turn there could only read its posts and be refused a reply, while a wake queued before
   * it closed, as for a mention, still runs there. A top-level post in a project's channel, general
   * or a workstream's, counts only for a reader it asks until it is `channelPostWaitMs` old, and
   * then for every reader who has not read it, so a turn there for anything else reads it sooner.
   */
  async unreadByConversation(
    actor: Actor,
    options: { channelPostWaitMs?: number | undefined } = {},
  ): Promise<UnreadConversation[]> {
    const { cursors, upto } = await this.digestSnapshot(actor.name);
    const waited = this.now().getTime() - (options.channelPostWaitMs ?? CHANNEL_POST_WAIT_MS);
    const counts = new Map<string, UnreadConversation>();
    const threadCounts = new Map<Ulid, ThreadCount>();
    const unscoped = { name: actor.name, role: actor.role };
    for (const { scope, part, message, news, asked } of await this.digestSince(
      unscoped,
      cursors,
      upto,
    )) {
      // News waits for the citizen's next turn; it is never a reason for one.
      if (
        news === true ||
        message.step !== undefined ||
        message.author === SYSTEM_ACTOR.name ||
        message.notice?.kind === "knowledge"
      ) {
        continue;
      }
      const project = parseChannelRef(message.channel).project;
      const posted = project ?? SOCIETY_SCOPE;
      if (posted !== scope && scope !== SOCIETY_SCOPE) {
        continue;
      }
      const thread = threadOfPart(part);
      // A project's channel is read at the next turn there: a top-level post asks a turn of whoever
      // it asks, and of everyone else only once it has waited unread for `channelPostWaitMs`.
      if (
        thread === undefined &&
        project !== null &&
        asked !== true &&
        Date.parse(message.ts) > waited
      ) {
        continue;
      }
      if (thread !== undefined) {
        let counted = threadCounts.get(thread);
        if (counted === undefined) {
          counted = await this.threadCount(actor, thread);
          threadCounts.set(thread, counted);
        }
        const forReader =
          counted === "every" ||
          (counted !== "none" && asked === true) ||
          (counted === "asks-user" && message.mentions.includes(USER_NAME));
        if (!forReader) {
          continue;
        }
      }
      const key = conversationKey(scope, part);
      const entry = counts.get(key) ?? {
        scope,
        thread: thread ?? null,
        channel: channelOfPart(part) ?? null,
        place: placeOfPart(part) ?? null,
        count: 0,
      };
      counts.set(key, { ...entry, count: entry.count + 1 });
    }
    return [...counts.values()];
  }

  /**
   * A reader's cursors and the id below which every message is already on disk, taken under the
   * mutex, which a digest scan then leaves: messages carry ids from the same monotonic source and are
   * written under the mutex, so the scan, which counts nothing newer than the mark, cannot pass over
   * one written while it reads, and a post never waits for a scan.
   */
  private digestSnapshot(agent: Name): Promise<{ cursors: Cursors; upto: Ulid }> {
    return this.mutex.run(async () => ({
      cursors: await this.readCursors(agent),
      upto: this.newId(),
    }));
  }

  private async readCursors(agent: Name): Promise<Cursors> {
    const file = this.paths.agentCursors(agent);
    return (await exists(file)) ? readJson(file, CursorsSchema) : NO_CURSORS;
  }

  /** Moves each conversation's cursor to the newest message delivered there; a cursor never moves back. */
  private async advanceCursors(agent: Name, filed: readonly DigestEntry[]): Promise<void> {
    const cursors = await this.readCursors(agent);
    const scopes = { ...cursors.scopes };
    let news = newsStart(cursors);
    let moved = false;
    for (const { scope, part, message, news: isNews } of filed) {
      if (isNews === true) {
        if (news === null || message.id > news) {
          news = message.id;
          moved = true;
        }
        continue;
      }
      const key = conversationKey(scope, part);
      const current = scopes[key] ?? cursorOf(cursors, scope, part);
      if (current === null || message.id > current) {
        scopes[key] = message.id;
        moved = true;
      }
    }
    if (moved) {
      await writeJson(this.paths.agentCursors(agent), {
        ...cursors,
        scopes,
        ...(news === null ? {} : { news }),
      });
    }
  }

  /**
   * The digest after each conversation's cursor, oldest first, with the scope and thread each
   * message is filed in: what mentions the member, sits in a channel it follows, or belongs to a
   * thread it takes part in, and for the front desk, every post by the user that wakes it
   * (`userPostWakesDesk`) and every step note of the user's, wherever it is. With a conversation, only what is filed there: for a thread, every
   * message of the thread, since the conversation is about it; for a channel's, that channel's
   * top-level messages; for a project's in the society scope, the top-level messages of every
   * channel of a project the member is not in; for a scope's home, general's, since each thread,
   * each other channel, and each such project is a conversation of its own. Nothing newer than
   * `upto` counts (see `digestSnapshot`).
   */
  private async digestSince(
    actor: Actor,
    cursors: Cursors,
    upto: Ulid,
    conversation?: { scope: Name; part: string | null },
  ): Promise<DigestEntry[]> {
    const conversationThread = threadOfPart(conversation?.part);
    if (conversation !== undefined && conversationThread !== undefined) {
      const { scope, part } = conversation;
      const found = await this.tryFindThread(conversationThread);
      if (found === null) {
        return [];
      }
      const messages = await this.readMessagesIn(
        this.paths.threadMessages(found.threads, conversationThread),
        cursorOf(cursors, scope, part),
        upto,
      );
      return messages
        .filter((message) => message.author !== actor.name)
        .map((message) => ({ scope, part, message }))
        .toSorted(byId);
    }
    const agent = await this.readAgent(actor.name);
    const charter = await this.readRole(agent.role);
    const subscribed = new Set(agent.subscriptions);
    const frontDesk = charter.wakeTriggers.includes(FRONT_DESK_TRIGGER);
    // The records of the citizens the user's posts name, read once each.
    const citizens = new Map<string, Agent | null>();
    const namedIn = async (mentions: readonly string[]): Promise<Agent[]> => {
      const found: Agent[] = [];
      for (const name of mentions) {
        if (!citizens.has(name)) {
          citizens.set(name, await this.readAgent(name).catch(() => null));
        }
        const citizen = citizens.get(name);
        if (citizen !== undefined && citizen !== null) {
          found.push(citizen);
        }
      }
      return found;
    };
    // The first message of each thread a post by the user is in, read once each.
    const firsts = new Map<Ulid, Ulid | null>();
    const opensThread = async (message: Message): Promise<boolean> => {
      if (message.thread === undefined) {
        return false;
      }
      if (!firsts.has(message.thread)) {
        firsts.set(message.thread, await this.firstInThread(message.thread));
      }
      return firsts.get(message.thread) === message.id;
    };
    const threadParticipation = new Map<Ulid, boolean>();
    const openChannels = new Map<ChannelRef, boolean>();
    const liveProjects = new Map<Name, boolean>();
    const collected: DigestEntry[] = [];
    // A society role reads the society's news in its own scope; a work role reads it in whichever
    // of its general conversations comes first.
    const newsFrom = charter.societyScope ? undefined : newsStart(cursors);
    // Read from the oldest cursor any conversation of the scopes may resume from.
    const scopes =
      conversation !== undefined ? [conversation.scope] : [...agent.memberships, SOCIETY_SCOPE];
    const starts = [
      ...scopes.flatMap((each) =>
        conversation === undefined
          ? [
              cursorOf(cursors, each),
              cursors.digest,
              channelStart(cursors, each),
              placeStart(cursors, each),
            ]
          : [cursorOf(cursors, each, conversation.part)],
      ),
      ...(newsFrom === undefined ? [] : [newsFrom]),
    ];
    const known = starts.filter((start): start is Ulid => start !== null);
    const since =
      known.length < starts.length
        ? null
        : (known.toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0))[0] ?? null);

    for await (const message of this.messagesBetween(since, upto)) {
      const filedIn = wakeScope(agent, parseChannelRef(message.channel).project);
      const thread = message.thread ?? null;
      const asked =
        message.mentions.includes(actor.name) ||
        (frontDesk &&
          message.author === USER_NAME &&
          (message.step !== undefined ||
            userPostWakesDesk(actor.name, await namedIn(message.mentions), {
              channel: message.channel,
              opensThread: await opensThread(message),
            })));
      // News: a post outside the citizen's projects, in a channel it follows, asking nothing of it,
      // which only a general conversation carries.
      if (newsFrom !== undefined && thread === null && filedIn === SOCIETY_SCOPE && !asked) {
        if (
          (conversation === undefined || conversation.part === null) &&
          (newsFrom === null || message.id > newsFrom) &&
          subscribed.has(message.channel) &&
          message.author !== actor.name
        ) {
          collected.push({
            scope: conversation?.scope ?? SOCIETY_SCOPE,
            part: null,
            message,
            news: true,
          });
        }
        continue;
      }
      // A top-level post in a channel of the place other than general is that channel's business
      // while the channel is open; an archived channel's conversation has ended, so home reads it.
      const named = thread === null ? channelConversation(filedIn, message.channel) : undefined;
      let open = named === undefined ? undefined : openChannels.get(message.channel);
      if (named !== undefined && open === undefined) {
        open = await this.channelOpen(message.channel);
        openChannels.set(message.channel, open);
      }
      // Read from the society scope, a top-level post in any channel of a project is that
      // project's business while the project is not archived, and the society's home's after.
      const project = thread === null ? placeConversation(filedIn, message.channel) : undefined;
      let live = project === undefined ? undefined : liveProjects.get(project);
      if (project !== undefined && live === undefined) {
        live = await this.projectLive(project);
        liveProjects.set(project, live);
      }
      const part = thread ?? (open === true ? `#${named}` : live === true ? `~${project}` : null);
      if (
        conversation !== undefined &&
        (filedIn !== conversation.scope || part !== conversation.part)
      ) {
        continue;
      }
      const cursor = cursorOf(cursors, filedIn, part);
      if (cursor !== null && message.id <= cursor) {
        continue;
      }
      let include = asked;
      if (!include && thread === null) {
        include = subscribed.has(message.channel);
      }
      if (!include && thread !== null) {
        let participates = threadParticipation.get(thread);
        if (participates === undefined) {
          const found = await this.tryFindThread(thread);
          participates =
            found !== null && (await this.participatesInThread(actor, found.thread, found.threads));
          threadParticipation.set(thread, participates);
        }
        include = participates;
      }
      if (include && message.author !== actor.name) {
        collected.push({ scope: filedIn, part, message, ...(asked ? { asked: true } : {}) });
      }
    }
    return collected.toSorted(byId);
  }

  async search(actor: Actor, input: VerbInput<"search">): Promise<SearchHit[]> {
    const args = VerbInputs.search.parse(input);
    await this.authorize(actor, "search");
    const needle = args.query.toLowerCase();
    const hits: SearchHit[] = [];
    const projectFilter =
      args.project ??
      (args.channel === undefined ? undefined : parseChannelRef(args.channel).project);

    for await (const message of this.iterateMessages(null, projectFilter ?? undefined)) {
      if (args.channel !== undefined && message.channel !== args.channel) {
        continue;
      }
      if (message.body.toLowerCase().includes(needle)) {
        hits.push({
          kind: "message",
          ref: `${message.channel}#${message.id}`,
          snippet: snippetAround(message.body, args.query),
        });
        if (hits.length >= args.limit) {
          return hits;
        }
      }
    }
    const projects =
      projectFilter === undefined || projectFilter === null
        ? await listDirs(this.paths.projects())
        : [projectFilter];
    for (const project of projects) {
      for (const task of await this.listTasks(project)) {
        const haystack = `${task.title}\n${task.body}`;
        if (haystack.toLowerCase().includes(needle)) {
          hits.push({
            kind: "task",
            ref: `${project}/tasks/${task.id}`,
            snippet: snippetAround(haystack, args.query),
          });
          if (hits.length >= args.limit) {
            return hits;
          }
        }
      }
      for (const file of await listFiles(this.paths.projectKnowledge(project))) {
        const content = await readFile(
          path.join(this.paths.projectKnowledge(project), file),
          "utf8",
        );
        if (content.toLowerCase().includes(needle)) {
          hits.push({
            kind: "knowledge",
            ref: `${project}/knowledge/${file}`,
            snippet: snippetAround(content, args.query),
          });
          if (hits.length >= args.limit) {
            return hits;
          }
        }
      }
    }
    if (projectFilter !== undefined && projectFilter !== null) {
      return hits;
    }
    // Shared tiers, then the caller's own archive and skills; another citizen's home is never read.
    const shared: Array<{ kind: SearchHit["kind"]; ref: string; file: string }> = [];
    for (const file of await listFiles(this.paths.societyKnowledge())) {
      shared.push({
        kind: "knowledge",
        ref: `society/knowledge/${file}`,
        file: path.join(this.paths.societyKnowledge(), file),
      });
    }
    for (const skill of await this.listSocietySkills()) {
      shared.push({ kind: "skill", ref: `society/skills/${skill.name}`, file: skill.path });
    }
    for (const skill of await this.listAgentSkills(actor.name)) {
      shared.push({ kind: "skill", ref: `skills/${skill.name}`, file: skill.path });
    }
    for (const file of await listFiles(this.paths.agentMemory(actor.name))) {
      shared.push({
        kind: "memory",
        ref: `memory/${file}`,
        file: path.join(this.paths.agentMemory(actor.name), file),
      });
    }
    for (const entry of shared) {
      const content = await readFile(entry.file, "utf8");
      if (content.toLowerCase().includes(needle)) {
        hits.push({
          kind: entry.kind,
          ref: entry.ref,
          snippet: snippetAround(content, args.query),
        });
        if (hits.length >= args.limit) {
          return hits;
        }
      }
    }
    return hits;
  }

  /**
   * Writes a topic: a project's by its members, the society's by the curating roles. The note in
   * the matching general channel carries no mention, so nobody is woken. A turn reads a topic from
   * the copy of the projection pulled when it started, so a revision other than the current one, 0
   * for a topic not there, means someone wrote or removed it since; the refusal carries the current
   * text, which that copy lacks. Edits are made to the current text, and answered with the stored
   * text's hash in its place, so a small change to a long topic costs its writer no copy of it.
   */
  async writeKnowledge(
    actor: Actor,
    input: VerbInput<"write_knowledge">,
  ): Promise<Knowledge | EditedKnowledge> {
    const args = VerbInputs.write_knowledge.parse(input);
    await this.authorize(actor, "write_knowledge");
    return this.mutex.run(async () => {
      await this.assertMayCurate(actor, args.project);
      const file = this.knowledgeFile(args.project, args.topic);
      const current = (await exists(file))
        ? await this.knowledgeAt(file, args.project, args.topic)
        : null;
      const place = args.project ?? "the society";
      const subject = `the knowledge topic ${args.topic} of ${place}`;
      if (current === null && args.edits !== undefined) {
        throw new BoardError(
          "INVALID_STATE",
          `${place} has no knowledge topic ${args.topic} to edit: it was removed since you read it, or never written. Write its whole text as body, with revision 0, to start it.`,
        );
      }
      if (current === null && args.revision !== 0) {
        throw new BoardError(
          "INVALID_STATE",
          `${place} has no knowledge topic ${args.topic}, so it has no revision ${args.revision}: it was removed since you read it, or never written. Write it with revision 0 to start it anew.`,
        );
      }
      if (current !== null && args.revision !== current.revision) {
        throw new BoardError(
          "INVALID_STATE",
          `${subject} is at revision ${current.revision}, updated by ${current.updatedBy} at ${current.updatedAt}, not ${args.revision}. Merge your changes into its current text, below, and write again with revision ${current.revision}.\n\n${current.body}`,
        );
      }
      const body = args.body ?? applyEdits(current?.body ?? "", args.edits ?? [], subject);
      // Written anew after a removal, a topic goes on from the revision it was removed at, so a
      // write that read the removed text never passes as one over the new.
      const base = current?.revision ?? (await this.removedRevision(args.project, args.topic));
      const data = KnowledgeSchema.parse({
        topic: args.topic,
        project: args.project,
        revision: base + 1,
        updatedBy: actor.name,
        updatedAt: this.now().toISOString(),
      });
      const replaced = current !== null;
      await writeMarkdown(file, data, body);
      await this.events.append("knowledge.written", actor.name, {
        topic: args.topic,
        project: args.project,
        replaced,
        revision: data.revision,
      });
      const where = args.project === null ? "general" : channelRef(args.project, "general");
      await this.appendMessage(
        actor.name,
        where,
        `Knowledge ${replaced ? "updated" : "written"}: ${args.topic}. It is under knowledge/${args.topic}.md${
          args.project === null ? " of the society" : ""
        }.`,
        {
          kind: "knowledge",
          action: replaced ? "updated" : "written",
          topic: args.topic,
          project: args.project,
        },
      );
      return args.edits === undefined
        ? { ...data, body }
        : EditedKnowledgeSchema.parse({ ...data, bodySha256: bodySha256(body) });
    });
  }

  /**
   * Retires a topic, by whoever may write it. Its file leaves the knowledge directory, so no turn,
   * search, or digest finds it again, and is set aside under `state/removed-knowledge`, outside
   * the projection, for the user to restore by hand. The note in the matching general channel
   * carries no mention, as a write's does.
   */
  async removeKnowledge(
    actor: Actor,
    input: VerbInput<"remove_knowledge">,
  ): Promise<RemovedKnowledge> {
    const args = VerbInputs.remove_knowledge.parse(input);
    await this.authorize(actor, "remove_knowledge");
    return this.mutex.run(async () => {
      await this.assertMayCurate(actor, args.project);
      const file = this.knowledgeFile(args.project, args.topic);
      if (!(await exists(file))) {
        throw new BoardError(
          "NOT_FOUND",
          `${args.project ?? "the society"} has no knowledge topic ${args.topic}`,
        );
      }
      const removed = RemovedKnowledgeSchema.parse({
        topic: args.topic,
        project: args.project,
        removedBy: actor.name,
        removedAt: this.now().toISOString(),
      });
      const aside = this.paths.removedKnowledge(args.project ?? SOCIETY_SCOPE);
      await mkdir(aside, { recursive: true });
      // The time keeps every removal of a topic written again and removed again.
      await rename(
        file,
        path.join(aside, `${args.topic}.${removed.removedAt.replaceAll(":", "-")}.md`),
      );
      await this.events.append("knowledge.removed", actor.name, {
        topic: args.topic,
        project: args.project,
      });
      const where = args.project === null ? "general" : channelRef(args.project, "general");
      await this.appendMessage(
        actor.name,
        where,
        `Knowledge removed: ${args.topic}. It is no longer under knowledge/${args.topic}.md${
          args.project === null ? " of the society" : ""
        }.`,
        { kind: "knowledge", action: "removed", topic: args.topic, project: args.project },
      );
      return removed;
    });
  }

  /** Society knowledge is the steward's and the user's; a project's, its members' too. */
  private async assertMayCurate(actor: Actor, project: Name | null): Promise<void> {
    if (project === null) {
      if (!CURATING_ROLES.includes(actor.role)) {
        throw new BoardError(
          "FORBIDDEN",
          "society knowledge is curated by the steward and the user",
        );
      }
      return;
    }
    const active = await this.readActiveProject(project);
    if (!CURATING_ROLES.includes(actor.role) && !active.members.includes(actor.name)) {
      throw new BoardError("FORBIDDEN", `${actor.name} is not a member of ${project}`);
    }
  }

  /**
   * Takes a skill out of the society's skills, by the steward or the user. Its directory leaves
   * the projection, so no skills index or search lists it from the next turn, and is set aside
   * under `state/removed-skills` for the user to restore by hand. The notice is the board's, as a
   * promotion's is, so a removal by the user wakes no front desk, and quotes the reason without
   * its mentions. The proposer's own copy in its home is not touched.
   */
  async removeSkill(actor: Actor, input: VerbInput<"remove_skill">): Promise<RemovedSkill> {
    const args = VerbInputs.remove_skill.parse(input);
    await this.authorize(actor, "remove_skill");
    if (!CURATING_ROLES.includes(actor.role)) {
      throw new BoardError(
        "FORBIDDEN",
        "the society's skills are curated by the steward and the user",
      );
    }
    return this.mutex.run(async () => {
      if (!(await exists(this.paths.societySkillFile(args.name)))) {
        throw new BoardError("NOT_FOUND", `the society has no skill ${args.name}`);
      }
      const removed = RemovedSkillSchema.parse({
        name: args.name,
        reason: args.reason,
        removedBy: actor.name,
        removedAt: this.now().toISOString(),
      });
      const aside = this.paths.removedSkills();
      await mkdir(aside, { recursive: true });
      // The time keeps every removal of a skill promoted again and removed again.
      await rename(
        this.paths.societySkill(args.name),
        path.join(aside, `${args.name}.${removed.removedAt.replaceAll(":", "-")}`),
      );
      await this.events.append("skill.removed", actor.name, {
        name: args.name,
        reason: args.reason,
      });
      await this.appendMessage(
        SYSTEM_ACTOR.name,
        "general",
        `Skill ${args.name} removed from the society by ${actor.name}: ${asSentence(withoutMentions(args.reason))} Every citizen's skills index stops listing it from its next turn.`,
      );
      return removed;
    });
  }

  /**
   * Replaces or edits a project's dashboard, by a member or the user. A turn reads the dashboard
   * from the copy of the projection pulled when it started, so a revision other than the current
   * one means someone updated it since; the refusal carries the current text, which that copy
   * lacks. Edits are made and answered as `writeKnowledge` does a topic's.
   */
  async updateDashboard(
    actor: Actor,
    input: VerbInput<"update_dashboard">,
  ): Promise<Dashboard | EditedDashboard> {
    const args = VerbInputs.update_dashboard.parse(input);
    await this.authorize(actor, "update_dashboard");
    return this.mutex.run(async () => {
      const project = await this.readActiveProject(args.project);
      if (actor.role !== USER_ROLE && !project.members.includes(actor.name)) {
        throw new BoardError("FORBIDDEN", `${actor.name} is not a member of ${args.project}`);
      }
      const current = await this.dashboardOf(args.project);
      const subject = `the dashboard of ${args.project}`;
      if (args.revision !== current.revision) {
        const by =
          current.updatedBy === undefined
            ? ""
            : `, updated by ${current.updatedBy} at ${current.updatedAt ?? "an unknown time"}`;
        throw new BoardError(
          "INVALID_STATE",
          `${subject} is at revision ${current.revision}${by}, not ${args.revision}. Merge your changes into its current text, below, and update again with revision ${current.revision}.\n\n${current.body}`,
        );
      }
      const updated = DashboardSchema.parse({
        project: args.project,
        revision: current.revision + 1,
        updatedBy: actor.name,
        updatedAt: this.now().toISOString(),
        body: args.body ?? applyEdits(current.body, args.edits ?? [], subject),
      });
      const { body, ...frontmatter } = updated;
      await writeMarkdown(this.paths.dashboard(args.project), frontmatter, body);
      await this.events.append("dashboard.updated", actor.name, {
        project: args.project,
        revision: updated.revision,
      });
      return args.edits === undefined
        ? updated
        : EditedDashboardSchema.parse({ ...frontmatter, bodySha256: bodySha256(body) });
    });
  }

  /**
   * Keeps an image a citizen's turn names by its path, read on the runner the turn runs on, which
   * refuses a file outside the turn's worktree, the citizen's home, and the system temp folder.
   * Only a PNG, JPEG, GIF, or WebP of at most `IMAGE_LIMIT_BYTES` is kept, checked here again
   * whatever the runner said, without its metadata, under a new id outside the projection, so no
   * runner mirrors it and no prompt carries it: a post shows the image by its `image:` address.
   */
  async uploadImage(actor: Actor, input: VerbInput<"upload_image">): Promise<UploadedImage> {
    const args = VerbInputs.upload_image.parse(input);
    await this.authorize(actor, "upload_image");
    if (actor.scope === undefined) {
      throw new BoardError(
        "INVALID_STATE",
        "upload_image reads the file on the machine a turn runs on, so only a turn can call it",
      );
    }
    if (this.imageSource === null) {
      throw new BoardError("NOT_FOUND", "this board has no runners to read an image from");
    }
    // Read outside the mutex: the runner may take a while, and the board waits for nobody.
    const bytes = await this.imageSource(actor, args.path);
    return this.keepImage(actor, bytes, args.path, path.basename(args.path));
  }

  /**
   * Keeps an image the user posts from a composer, as its bytes, under the same checks as an image
   * a turn uploads. `name`, the file's, describes it in the markdown answered; without one the
   * description is empty, for the user to write.
   */
  async postImage(actor: Actor, bytes: Uint8Array, name?: string): Promise<UploadedImage> {
    this.assertUser(
      actor,
      "only the user posts an image's bytes; a turn uploads one with upload_image",
    );
    const given = name === undefined ? "" : ImageNameSchema.parse(name);
    return this.keepImage(actor, bytes, given === "" ? "the image" : given, given);
  }

  /**
   * Keeps `bytes` under a new id when they are a PNG, JPEG, GIF, or WebP of at most
   * `IMAGE_LIMIT_BYTES` that reads to its end, without its metadata (`withoutMetadata`), and
   * answers the markdown that shows it, described by `name`. `what` names the image in a refusal.
   * The limit is for the bytes as they came, as the route's body cap measures them, and bounds
   * what is read; what is kept is checked against it too, since an orientation written smaller
   * than the board writes it grows by a few bytes. The runner, the web's composer, and the app
   * strip an image before they send it, and stripping it again changes nothing, but an older
   * runner, page, or app sends one as it was.
   */
  private async keepImage(
    actor: Actor,
    bytes: Uint8Array,
    what: string,
    name: string,
  ): Promise<UploadedImage> {
    const type = imageTypeOf(bytes);
    if (type === null) {
      throw new BoardError(
        "VALIDATION",
        `${what} is not a PNG, JPEG, GIF, or WebP image by its first bytes`,
      );
    }
    if (bytes.byteLength > IMAGE_LIMIT_BYTES) {
      throw new BoardError(
        "VALIDATION",
        `${what} is ${bytes.byteLength} bytes, over the ${IMAGE_LIMIT_BYTES} an image may be`,
      );
    }
    // Read before the mutex, which every other write waits on: an image of 8 MiB built to take the
    // most steps takes a few hundred milliseconds.
    const kept = withoutMetadata(bytes);
    if (kept === null) {
      throw new BoardError(
        "VALIDATION",
        `${what} does not read to its end as a ${IMAGE_KIND_NAMES[type]}, so its metadata cannot be told from its picture; save it again and send that copy`,
      );
    }
    if (kept.byteLength > IMAGE_LIMIT_BYTES) {
      throw new BoardError(
        "VALIDATION",
        `${what} is ${kept.byteLength} bytes without its metadata, over the ${IMAGE_LIMIT_BYTES} an image may be`,
      );
    }
    return this.mutex.run(async () => {
      const id = this.newId();
      await writeFileAtomic(this.paths.image(id), kept);
      await this.events.append("image.uploaded", actor.name, {
        id,
        type,
        size: kept.byteLength,
      });
      const description = imageDescription(name);
      return {
        id,
        type,
        size: kept.byteLength,
        markdown: `![${description}](${IMAGE_SCHEME}${id})`,
      };
    });
  }

  /**
   * Opens an image the board keeps for the calling turn, by its id or its `image:<id>` address:
   * the runner the turn runs on writes the bytes to a file in a folder of the turn's own in the
   * system temp folder, removed when the turn ends, and the board answers its path, for the
   * citizen to open with its own file tools, since a post reaches a turn as markdown and an image
   * in it as its address. Any image the board keeps may be opened: every post, brief, topic, and
   * dashboard that could show one is in the projection every turn reads.
   */
  async openImage(actor: Actor, input: VerbInput<"read_image">): Promise<ImageFile> {
    const args = VerbInputs.read_image.parse(input);
    await this.authorize(actor, "read_image");
    if (actor.scope === undefined) {
      throw new BoardError(
        "INVALID_STATE",
        "read_image writes the image on the machine a turn runs on, so only a turn can call it",
      );
    }
    if (this.imageSink === null) {
      throw new BoardError("NOT_FOUND", "this board has no runners to write an image to");
    }
    const id = imageIdOf(args.image_id);
    const { type, bytes } = await this.readImage(id);
    const file = await this.imageSink(actor, { id, type, bytes });
    return { id, type, size: bytes.byteLength, path: file };
  }

  /** An uploaded image's bytes and kind, which its first bytes tell. */
  async readImage(id: Ulid): Promise<{ type: ImageType; bytes: Uint8Array }> {
    const file = this.paths.image(UlidSchema.parse(id));
    if (!(await exists(file))) {
      throw new BoardError("NOT_FOUND", `image ${id} not found`);
    }
    const bytes = await readFile(file);
    const type = imageTypeOf(bytes);
    if (type === null) {
      throw new BoardError("NOT_FOUND", `image ${id} is not an image the board shows`);
    }
    return { type, bytes };
  }

  /** Every cron, ended ones included, oldest first. */
  async listCrons(): Promise<Cron[]> {
    const crons: Cron[] = [];
    for (const file of await listFiles(this.paths.crons())) {
      crons.push(await this.readCronFile(path.join(this.paths.crons(), file)));
    }
    return crons;
  }

  async readCron(id: Ulid): Promise<Cron> {
    const file = this.paths.cron(id);
    if (!(await exists(file))) {
      throw new BoardError("NOT_FOUND", `cron ${id} not found`);
    }
    return this.readCronFile(file);
  }

  /**
   * Sets a cron: one that wakes its setter, or, set by a planning role, any citizen. Without a
   * place named it fires in the conversation of the turn that set it.
   */
  async createCron(actor: Actor, input: VerbInput<"create_cron">): Promise<Cron> {
    const args = VerbInputs.create_cron.parse(input);
    await this.authorize(actor, "create_cron");
    const target = args.agent ?? actor.name;
    this.assertMayCron(actor, target, "set");
    if ((args.cron === undefined) === (args.at === undefined)) {
      throw new BoardError(
        "VALIDATION",
        "a cron needs either cron, a five-field expression, or at, one time",
      );
    }
    return this.mutex.run(async () => {
      const agent = await this.readAgent(target);
      if (agent.status !== "active" || agent.cli === null) {
        throw new BoardError("INVALID_STATE", `${target} takes no turns, so no cron can wake it`);
      }
      const where = await this.cronConversation(actor, agent, args);
      const now = this.now();
      const schedule = await this.cronSchedule(args, undefined, now);
      if (schedule === undefined) {
        throw new BoardError("VALIDATION", "a cron needs a schedule");
      }
      const cron = await this.writeCron({
        id: this.newId(),
        title: args.title,
        agent: agent.name,
        ...where,
        schedule,
        createdBy: actor.name,
        createdAt: now.toISOString(),
        since: now.toISOString(),
        failures: 0,
        note: args.note,
      });
      await this.events.append("cron.created", actor.name, {
        ...this.cronPayload(cron),
        title: cron.title,
        schedule: cron.schedule,
      });
      return cron;
    });
  }

  /** Pauses, resumes, retitles, rewrites, or reschedules a cron; resuming or rescheduling starts it afresh. */
  async updateCron(actor: Actor, input: VerbInput<"update_cron">): Promise<Cron> {
    const args = VerbInputs.update_cron.parse(input);
    await this.authorize(actor, "update_cron");
    if (args.cron !== undefined && args.at !== undefined) {
      throw new BoardError("VALIDATION", "a cron fires on an expression or at one time, not both");
    }
    return this.mutex.run(async () => {
      const current = await this.readCron(args.cron_id);
      this.assertMayCron(actor, current.agent, "change");
      if (current.ended !== undefined) {
        throw new BoardError(
          "INVALID_STATE",
          `cron ${current.id} has ended (${current.ended.reason})`,
        );
      }
      const now = this.now();
      const schedule = await this.cronSchedule(args, current.schedule, now);
      const resumed = args.paused === false && current.paused !== undefined;
      const changed = [
        ...(args.title === undefined ? [] : ["title"]),
        ...(args.note === undefined ? [] : ["note"]),
        ...(schedule === undefined ? [] : ["schedule"]),
        ...(args.paused === true && current.paused === undefined ? ["paused"] : []),
        ...(resumed ? ["resumed"] : []),
      ];
      if (changed.length === 0 && args.paused === undefined) {
        throw new BoardError(
          "VALIDATION",
          "update_cron needs paused, title, note, cron, timezone, or at",
        );
      }
      const ts = now.toISOString();
      const { paused: wasPaused, ...rest } = current;
      const paused =
        args.paused === undefined
          ? wasPaused
          : args.paused
            ? (wasPaused ?? { at: ts, by: actor.name })
            : undefined;
      const cron = await this.writeCron({
        ...rest,
        ...(args.title === undefined ? {} : { title: args.title }),
        ...(args.note === undefined ? {} : { note: args.note }),
        ...(schedule === undefined ? {} : { schedule }),
        ...(schedule !== undefined || resumed ? { since: ts } : {}),
        ...(paused === undefined ? {} : { paused }),
      });
      if (changed.length > 0) {
        await this.events.append("cron.updated", actor.name, {
          ...this.cronPayload(cron),
          changed,
          ...(schedule === undefined ? {} : { schedule }),
        });
      }
      return cron;
    });
  }

  /** Ends a cron for good: its setter's, or anyone's for a planning role. */
  async removeCron(actor: Actor, input: VerbInput<"remove_cron">): Promise<Cron> {
    const args = VerbInputs.remove_cron.parse(input);
    await this.authorize(actor, "remove_cron");
    return this.mutex.run(async () => {
      const current = await this.readCron(args.cron_id);
      this.assertMayCron(actor, current.agent, "end");
      if (current.ended !== undefined) {
        throw new BoardError(
          "INVALID_STATE",
          `cron ${current.id} has ended already (${current.ended.reason})`,
        );
      }
      return this.endCronUnlocked(current, actor.name, args.reason);
    });
  }

  /** A cron wakes its setter; one that wakes another citizen is the planning roles' to set, change, and end. */
  private assertMayCron(actor: Actor, agent: Name, what: string): void {
    if (agent !== actor.name && !PLANNING_ROLES.includes(actor.role)) {
      throw new BoardError(
        "FORBIDDEN",
        `only the user, the steward, and the concierge ${what} a cron that wakes another citizen`,
      );
    }
  }

  /**
   * Where a cron fires for its citizen: the thread, the channel, or the scope's home it names, else
   * the conversation of the turn that set it when it wakes its setter, a project's channels' in
   * the society scope included, else its home outside projects.
   */
  private async cronConversation(
    actor: Actor,
    agent: Agent,
    named: {
      readonly project?: Name | undefined;
      readonly thread_id?: Ulid | undefined;
      readonly channel?: Name | undefined;
    },
  ): Promise<{ scope: Name; thread?: Ulid; channel?: Name; place?: Name }> {
    const own = actor.name === agent.name;
    if (
      named.project === undefined &&
      named.thread_id === undefined &&
      named.channel === undefined
    ) {
      if (own && actor.scope === SOCIETY_SCOPE && actor.place !== undefined) {
        await this.readActiveProject(actor.place);
        return { scope: SOCIETY_SCOPE, place: actor.place };
      }
      return own && actor.scope !== undefined
        ? this.cronConversation(actor, agent, {
            project: actor.scope,
            thread_id: actor.thread,
            channel: actor.channel,
          })
        : { scope: SOCIETY_SCOPE };
    }
    if (named.thread_id !== undefined) {
      const { thread } = await this.findThreadFile(named.thread_id);
      if (thread.state !== "open") {
        throw new BoardError("INVALID_STATE", `thread ${thread.id} is closed`);
      }
      const scope = wakeScope(agent, parseChannelRef(thread.channel).project);
      if (named.project !== undefined && named.project !== scope) {
        throw new BoardError(
          "VALIDATION",
          `thread ${thread.id} is on ${thread.channel}, so ${agent.name}'s conversation there is in ${scope}, not ${named.project}`,
        );
      }
      return { scope, thread: thread.id };
    }
    const scope = named.project ?? (own ? actor.scope : undefined) ?? SOCIETY_SCOPE;
    if (scope !== SOCIETY_SCOPE) {
      await this.readActiveProject(scope);
      if (!agent.memberships.includes(scope)) {
        throw new BoardError("VALIDATION", `${agent.name} is not a member of ${scope}`);
      }
    }
    if (named.channel === undefined || named.channel === "general") {
      return { scope };
    }
    await this.assertChannelOpen(channelRef(scope === SOCIETY_SCOPE ? null : scope, named.channel));
    return { scope, channel: named.channel };
  }

  /**
   * The schedule a cron verb asks for, or undefined when it asks for none: an expression, read in
   * its zone or the society's, which must name a time to come and no two fires closer than the
   * floor, or one time to come. A zone alone keeps the expression of `existing`.
   */
  private async cronSchedule(
    args: {
      readonly cron?: string | undefined;
      readonly timezone?: string | null | undefined;
      readonly at?: string | undefined;
    },
    existing: CronSchedule | undefined,
    now: Date,
  ): Promise<CronSchedule | undefined> {
    if (args.at !== undefined) {
      if (args.timezone !== undefined) {
        throw new BoardError(
          "VALIDATION",
          "at carries its own offset; timezone is for a cron expression",
        );
      }
      const at = new Date(args.at);
      if (at <= now) {
        throw new BoardError("VALIDATION", `${args.at} has passed; a cron fires at a time to come`);
      }
      return { at: at.toISOString() };
    }
    if (args.cron === undefined && args.timezone === undefined) {
      return undefined;
    }
    const expression =
      args.cron ?? (existing === undefined || isOneTime(existing) ? undefined : existing.cron);
    if (expression === undefined) {
      throw new BoardError(
        "VALIDATION",
        "timezone is for a cron expression, which this cron has not",
      );
    }
    const kept =
      args.timezone === undefined && existing !== undefined && !isOneTime(existing)
        ? existing.timezone
        : (args.timezone ?? undefined);
    const schedule: CronSchedule = {
      cron: expression,
      ...(kept === undefined ? {} : { timezone: kept }),
    };
    const { timezone: societyZone } = await this.society();
    if (fireTimes(schedule, societyZone, now, 1).length === 0) {
      throw new BoardError("VALIDATION", `${expression} names no time to come`);
    }
    const gap = shortestGapMs(schedule, societyZone, now);
    if (gap !== null && gap < CRON_FLOOR_MS) {
      throw new BoardError(
        "VALIDATION",
        `${expression} fires ${Math.round(gap / 60_000)} minute(s) apart at its closest; a cron fires at most every ${CRON_FLOOR_MS / 60_000} minutes, and every fire is a turn`,
      );
    }
    return schedule;
  }

  /** A cron's events name its citizen and the conversation it fires in, as turn events do. */
  private cronPayload(cron: Cron): Record<string, unknown> {
    return {
      cronId: cron.id,
      agent: cron.agent,
      project: cron.scope,
      ...(cron.thread === undefined ? {} : { thread: cron.thread }),
      ...(cron.channel === undefined ? {} : { channel: cron.channel }),
      ...(cron.place === undefined ? {} : { place: cron.place }),
    };
  }

  private async readCronFile(file: string): Promise<Cron> {
    const doc = await readMarkdown(file, CronFrontmatterSchema);
    return { ...doc.data, note: doc.body.trimEnd() };
  }

  private async writeCron(cron: Cron): Promise<Cron> {
    const { note, ...frontmatter } = cron;
    const data = CronFrontmatterSchema.parse(
      Object.fromEntries(Object.entries(frontmatter).filter(([, value]) => value !== undefined)),
    );
    await writeMarkdown(this.paths.cron(cron.id), data, note);
    return { ...data, note };
  }

  private async endCronUnlocked(cron: Cron, by: Name, reason: string): Promise<Cron> {
    const ended = await this.writeCron({
      ...cron,
      ended: { at: this.now().toISOString(), by, reason },
    });
    await this.events.append("cron.ended", by, { ...this.cronPayload(ended), reason });
    return ended;
  }

  /** Ends every running cron `ends` picks, in the transaction that ends the conversation it fires in. */
  private async endCronsUnlocked(
    by: Name,
    reason: string,
    ends: (cron: Cron) => boolean,
  ): Promise<void> {
    for (const cron of await this.listCrons()) {
      if (cron.ended === undefined && ends(cron)) {
        await this.endCronUnlocked(cron, by, reason);
      }
    }
  }

  async openThread(actor: Actor, input: VerbInput<"open_thread">): Promise<Thread> {
    const args = VerbInputs.open_thread.parse(input);
    await this.authorize(actor, "open_thread");
    return this.mutex.run(async () => {
      await this.assertChannelOpen(args.channel);
      const key = args.idempotency_key;
      if (key !== undefined) {
        const opened = await this.keyedThread(args.channel, actor.name, key, args.title);
        if (opened !== null) {
          return opened;
        }
      }
      return this.openThreadUnlocked(actor.name, {
        id: this.newId(),
        channel: args.channel,
        title: args.title,
        ...(key === undefined ? {} : { idempotencyKey: key }),
      });
    });
  }

  /**
   * The thread `author` already opened on `channel` with `key`, among the newest
   * `THREAD_IDEMPOTENCY_LOOKBACK` threads of the channel's scope, or null. An open sent again with
   * its key is answered with it and writes nothing; the key sent with another title is refused, as
   * a post's with another body is.
   */
  private async keyedThread(
    channel: ChannelRef,
    author: Name,
    key: string,
    title: string,
  ): Promise<Thread | null> {
    const threads = this.paths.threadsOf(channel);
    // A thread's file is `<id>.md`, so the newest are found by name, whoever opened them.
    const newest = (await listFiles(threads)).slice(-THREAD_IDEMPOTENCY_LOOKBACK);
    // Read at once, and only a file whose text holds the key is parsed, as for a post.
    const texts = await Promise.all(
      newest.map((file) => readFile(path.join(threads, file), "utf8")),
    );
    for (let at = newest.length - 1; at >= 0; at -= 1) {
      const file = newest[at];
      if (file === undefined || texts[at]?.includes(key) !== true) {
        continue;
      }
      const doc = await readMarkdown(path.join(threads, file), ThreadFrontmatterSchema);
      const { data } = doc;
      if (data.idempotencyKey !== key || data.openedBy !== author || data.channel !== channel) {
        continue;
      }
      if (data.title.trim() !== title.trim()) {
        throw new BoardError(
          "ALREADY_EXISTS",
          `idempotency key ${key} was sent with another title, opening thread ${data.id}`,
        );
      }
      return { ...data, body: doc.body };
    }
    return null;
  }

  /** Writes a new open thread and its event. Callers hold the mutex and chose where it hangs. */
  private async openThreadUnlocked(
    by: Name,
    opening: {
      id: Ulid;
      channel: ChannelRef;
      title: string;
      subject?: ThreadSubject;
      idempotencyKey?: string;
    },
  ): Promise<Thread> {
    const { id, channel, title, subject, idempotencyKey } = opening;
    const threads = this.paths.threadsOf(channel);
    await ensureDir(this.paths.threadMessages(threads, id));
    const thread = await this.writeThread(threads, {
      id,
      channel,
      title,
      ...(subject === undefined ? {} : { subject }),
      state: "open",
      openedBy: by,
      openedAt: this.now().toISOString(),
      ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      body: "",
    });
    await this.events.append("thread.opened", by, {
      threadId: id,
      channel,
      subject: subject ?? null,
    });
    return thread;
  }

  /** Where a proposal's thread hangs, what it is called, and what it is about. */
  private proposalThreadOpening(proposal: Proposal): {
    id: Ulid;
    channel: ChannelRef;
    title: string;
    subject: ThreadSubject;
  } {
    const described = `${proposal.kind} proposal: ${describeCharter(proposal.kind, proposal.charter)}`;
    return {
      id: proposal.id,
      channel: "governance",
      title: described.slice(0, 200),
      subject: { kind: "proposal", id: proposal.id },
    };
  }

  /** The open thread of a proposal being decided, which `propose` opened with it. */
  private async proposalThreadUnlocked(proposal: Proposal): Promise<Thread> {
    const found = await this.tryFindThreadFile(proposal.id);
    if (found?.thread.state !== "open") {
      throw new BoardError("INVALID_STATE", `proposal ${proposal.id} has no open thread`);
    }
    return found.thread;
  }

  /** Where a task's thread hangs, what it is called, and what it is about. */
  private taskThreadOpening(task: Task): {
    id: Ulid;
    channel: ChannelRef;
    title: string;
    subject: ThreadSubject;
  } {
    return {
      id: task.id,
      channel: channelRef(task.project, task.channel),
      title: task.title,
      subject: { kind: "task", id: task.id },
    };
  }

  /**
   * The open thread of a task in play, for a verb about to post into it, which `createTask` opened
   * with the task; an ended task's thread closed with it.
   */
  private async taskThreadUnlocked(task: Task): Promise<Thread> {
    const found = await this.tryFindThreadFile(task.id);
    if (found?.thread.state === "open") {
      return found.thread;
    }
    throw new BoardError(
      "INVALID_STATE",
      task.status === "done" || task.status === "abandoned"
        ? `task ${task.id} is ${task.status} and its thread closed with it`
        : `task ${task.id} has no open thread`,
    );
  }

  /** Posts what a task verb was told to say into the task's thread, as its author, with the step it recorded. */
  private async postTaskNote(
    author: Name,
    task: Task,
    body: string,
    step?: TaskStep,
  ): Promise<Message> {
    const thread = await this.taskThreadUnlocked(task);
    return this.appendThreadMessage(author, thread.id, body, step === undefined ? {} : { step });
  }

  /**
   * Where the board learns which turns are in flight, from the server that hosts them, so it
   * refuses to end a conversation under someone else's turn.
   */
  watchTurns(source: () => readonly TurnInFlight[]): void {
    this.turnsInFlight = source;
  }

  /**
   * Where `upload_image` reads a file from: the runner the calling turn runs on, through the server
   * that hosts the runners. Without one, as in the admin CLI, nothing can be uploaded.
   */
  readImagesWith(source: ImageSource): void {
    this.imageSource = source;
  }

  /**
   * Where `read_image` writes an image to: the runner the calling turn runs on, through the server
   * that hosts the runners. Without one, as in the admin CLI, nothing can be opened.
   */
  openImagesWith(sink: ImageSink): void {
    this.imageSink = sink;
  }

  /**
   * Refuses to end conversations while another citizen's turn is in one of them: `cut` picks the
   * turns that would lose theirs. The caller's own turn is exempt, since ending a conversation
   * from inside it is how a citizen finishes there.
   */
  private assertNoTurnCut(actor: Actor, what: string, cut: (turn: TurnInFlight) => boolean): void {
    const busy = [
      ...new Set(
        this.turnsInFlight()
          .filter((turn) => cut(turn) && !ownTurn(actor, turn))
          .map((turn) => turn.agent),
      ),
    ].toSorted((a, b) => a.localeCompare(b));
    if (busy.length === 0) {
      return;
    }
    const one = busy.length === 1;
    throw new BoardError(
      "INVALID_STATE",
      `${what} while ${namesList(busy)} ${one ? "is in a turn" : "are in turns"} there; try again once ${one ? "it ends" : "they end"}, or stop ${one ? "it" : "them"}`,
    );
  }

  /** The open threads in a folder of threads that `keep` picks. */
  private async openThreadIds(dir: string, keep: (thread: Thread) => boolean): Promise<Set<Ulid>> {
    const ids = new Set<Ulid>();
    for (const file of await listFiles(dir)) {
      const doc = await readMarkdown(path.join(dir, file), ThreadFrontmatterSchema);
      if (doc.data.state === "open" && keep({ ...doc.data, body: doc.body })) {
        ids.add(doc.data.id);
      }
    }
    return ids;
  }

  /**
   * Refuses to archive or move a project while a turn runs in it, in a citizen's conversation of
   * its channels in the society scope, or in one of its open threads.
   */
  private async assertProjectQuiet(
    actor: Actor,
    slug: Name,
    what = `project ${slug} cannot be archived`,
  ): Promise<void> {
    const threads = await this.openThreadIds(this.paths.threads(slug), () => true);
    this.assertNoTurnCut(
      actor,
      what,
      (turn) =>
        turn.scope === slug ||
        turn.place === slug ||
        (turn.thread !== undefined && threads.has(turn.thread)),
    );
  }

  async closeThread(actor: Actor, input: VerbInput<"close_thread">): Promise<Message> {
    const args = VerbInputs.close_thread.parse(input);
    await this.authorize(actor, "close_thread");
    return this.mutex.run(async () => {
      const { thread, threads } = await this.findThreadFile(args.thread_id);
      if (thread.state !== "open") {
        throw new BoardError("INVALID_STATE", `thread ${thread.id} is not open`);
      }
      if (thread.subject !== undefined) {
        throw new BoardError(
          "INVALID_STATE",
          `thread ${thread.id} is ${thread.subject.kind} ${thread.subject.id}'s and closes when the ${
            thread.subject.kind === "task" ? "task ends" : "proposal is decided"
          }`,
        );
      }
      if (
        !PLANNING_ROLES.includes(actor.role) &&
        !(await this.participatesInThread(actor, thread, threads))
      ) {
        throw new BoardError(
          "FORBIDDEN",
          "only the thread's participants, the user, the steward, or the concierge may close it",
        );
      }
      this.assertNoTurnCut(
        actor,
        `thread ${thread.id} cannot close`,
        (turn) => turn.thread === thread.id,
      );
      const summary = await this.writeMessage(
        this.paths.channelDir(thread.channel),
        { author: actor.name, channel: thread.channel, closes: thread.id },
        `Thread closed: "${thread.title}" (${thread.id}).\n\n${args.summary}`,
      );
      await this.writeThread(threads, {
        ...thread,
        state: "closed",
        closedBy: actor.name,
        closedAt: summary.ts,
        body: args.summary,
      });
      await this.events.append("thread.closed", actor.name, {
        threadId: thread.id,
        channel: thread.channel,
      });
      await this.endCronsUnlocked(
        actor.name,
        "its thread closed",
        (cron) => cron.thread === thread.id,
      );
      return summary;
    });
  }

  async createTask(actor: Actor, input: VerbInput<"create_task">): Promise<Task> {
    const args = VerbInputs.create_task.parse(input);
    await this.authorize(actor, "create_task");
    return this.mutex.run(async () => {
      const project = await this.readActiveProject(args.project);
      if (args.parent_id !== undefined) {
        const parent = await this.findTask(args.parent_id);
        if (parent.project !== args.project) {
          throw new BoardError("VALIDATION", "a subtask must belong to its parent's project");
        }
      }
      if (args.stages?.some((stage) => stage.gate) === true) {
        this.assertMayGate(actor, "set a gate");
      }
      const planned: readonly PlanStage[] = args.stages ?? [{ name: "work", gate: false }];
      await this.validateAssignees(project.slug, planned);
      const stages = planned.map((stage, index) => stageFrom(stage, `s${index + 1}`));
      const first = stages[0];
      if (first === undefined) {
        throw new BoardError("VALIDATION", "a plan needs at least one stage");
      }
      await this.assertChannelOpen(channelRef(args.project, args.channel));
      const ts = this.now().toISOString();
      const frontmatter: TaskFrontmatter = TaskFrontmatterSchema.parse({
        id: this.newId(),
        project: args.project,
        channel: args.channel,
        title: args.title,
        status: "open",
        createdBy: actor.name,
        createdAt: ts,
        updatedAt: ts,
        ...(args.parent_id === undefined ? {} : { parentId: args.parent_id }),
        blockedBy: [],
        requiredCapabilities: args.required_capabilities,
        stages,
        stage: first.id,
        stageSince: ts,
        stageSeq: stages.length,
        onDone: project.onDone,
        completing: false,
      });
      const task = await this.writeTask(args.project, { ...frontmatter, body: args.body });
      await this.events.append("task.created", actor.name, {
        taskId: task.id,
        project: task.project,
        channel: task.channel,
        title: task.title,
        parentId: task.parentId ?? null,
        stage: task.stage,
      });
      await this.openThreadUnlocked(actor.name, this.taskThreadOpening(task));
      return task;
    });
  }

  /** Holds the task's current stage, or renews the lease on a stage the actor already holds. */
  async claimTask(actor: Actor, input: VerbInput<"claim_task">): Promise<Task> {
    const args = VerbInputs.claim_task.parse(input);
    await this.authorize(actor, "claim_task");
    return this.mutex.run(async () => {
      const location = await this.findTask(args.task_id);
      const current = location.task;
      const now = this.now();
      this.assertInPlay(current);
      if (current.status === "claimed" && !this.leaseExpired(current, now)) {
        if (current.claimedBy !== actor.name) {
          throw new BoardError(
            "CLAIM_CONFLICT",
            `task ${current.id} is held by ${current.claimedBy ?? "someone"}`,
          );
        }
        return this.writeTask(location.project, {
          ...current,
          leaseExpiresAt: this.leaseEnd(now),
          updatedAt: now.toISOString(),
        });
      }
      const lapsed = current.status === "claimed" ? current.claimedBy : undefined;
      if (lapsed !== undefined) {
        await this.events.append("lease.expired", lapsed, {
          taskId: current.id,
          project: location.project,
          stage: current.stage,
        });
      }
      await this.assertMayHold(actor, current);
      const task = await this.writeTask(location.project, {
        ...current,
        status: "claimed",
        claimedBy: actor.name,
        leaseExpiresAt: this.leaseEnd(now),
        updatedAt: now.toISOString(),
        stages: current.stages.map((stage) =>
          stage.id === current.stage && !stage.holders.includes(actor.name)
            ? { ...stage, holders: [...stage.holders, actor.name] }
            : stage,
        ),
      });
      await this.refreshMember(actor.name);
      if (lapsed !== undefined && lapsed !== actor.name) {
        await this.refreshMember(lapsed);
      }
      // The claimer's conversation, so the scheduler can tell a claim made elsewhere from one made
      // in the task's own thread, where the work happens.
      await this.events.append("task.claimed", actor.name, {
        taskId: task.id,
        project: location.project,
        stage: task.stage,
        ...(actor.thread === undefined ? {} : { thread: actor.thread }),
      });
      return task;
    });
  }

  async releaseTask(actor: Actor, input: VerbInput<"release_task">): Promise<Task> {
    const args = VerbInputs.release_task.parse(input);
    await this.authorize(actor, "release_task");
    return this.mutex.run(async () => {
      const location = await this.findTask(args.task_id);
      const current = location.task;
      if (current.status !== "claimed" || current.claimedBy === undefined) {
        throw new BoardError(
          "INVALID_TRANSITION",
          `task ${current.id} is ${current.status}; nobody holds its stage`,
        );
      }
      if (current.claimedBy !== actor.name && !PLANNING_ROLES.includes(actor.role)) {
        throw new BoardError(
          "FORBIDDEN",
          "only the holder, the user, the steward, or the concierge may release a stage",
        );
      }
      const ts = this.now().toISOString();
      const task = await this.writeTask(location.project, {
        ...current,
        status: "open",
        claimedBy: undefined,
        leaseExpiresAt: undefined,
        stageSince: ts,
        updatedAt: ts,
      });
      await this.refreshMember(current.claimedBy);
      await this.events.append("task.released", actor.name, {
        taskId: task.id,
        project: location.project,
        stage: task.stage,
      });
      return task;
    });
  }

  /**
   * Completes the current stage. The next stage becomes current and waits for its holder; past the
   * last stage the task is done, or completing while the project's completion effect runs.
   */
  async advanceTask(actor: Actor, input: VerbInput<"advance_task">): Promise<Task> {
    const args = VerbInputs.advance_task.parse(input);
    await this.authorize(actor, "advance_task");
    return this.mutex.run(async () => {
      const location = await this.findTask(args.task_id);
      const current = location.task;
      this.assertInPlay(current);
      const index = stageIndex(current, current.stage);
      const stage = current.stages[index];
      if (stage === undefined) {
        throw new BoardError("INVALID_STATE", `task ${current.id} has no stage ${current.stage}`);
      }
      const holds = current.status === "claimed" && current.claimedBy === actor.name;
      if (!holds && actor.role !== USER_ROLE) {
        throw new BoardError(
          "FORBIDDEN",
          `only the holder of stage ${stage.id} "${stage.name}" may advance it; claim it first`,
        );
      }
      const ts = this.now().toISOString();
      const completed: Stage = {
        ...stage,
        holders: stage.holders.includes(actor.name)
          ? stage.holders
          : [...stage.holders, actor.name],
        completedBy: actor.name,
        completedAt: ts,
      };
      const next = current.stages[index + 1];
      if (next === undefined && current.onDone === "ghpr" && current.pullRequest === undefined) {
        throw new BoardError(
          "INVALID_STATE",
          `task ${current.id} lands through its pull request: link it with update_task pull_request before the last stage completes, or have the user, the steward, or the concierge set the task's on_done to none`,
        );
      }
      if (next === undefined && current.onDone === "none") {
        this.assertNoTurnCut(
          actor,
          `task ${current.id} cannot end`,
          (turn) => turn.thread === current.id,
        );
      }
      // The rework after a send-back lasts until the task is back at the stage that returned it.
      const reworkDone =
        current.returned === undefined ||
        next === undefined ||
        index + 1 >= stageIndex(current, current.returned.from);
      const base: Task = {
        ...current,
        ...(reworkDone ? { returned: undefined } : {}),
        stages: current.stages.map((s, i) => (i === index ? completed : s)),
        claimedBy: undefined,
        leaseExpiresAt: undefined,
        updatedAt: ts,
      };
      // Posted before the task is written, since a task that ends here closes its thread.
      if (args.note !== undefined) {
        await this.postTaskNote(actor.name, current, args.note, {
          action: "advanced",
          stage: stage.id,
          to: next?.id ?? null,
        });
      }
      let task: Task;
      if (next !== undefined) {
        task = await this.writeTask(location.project, {
          ...base,
          status: "open",
          stage: next.id,
          stageSince: ts,
        });
      } else if (current.onDone === "none") {
        task = await this.writeEndedTask(actor.name, location.project, {
          ...base,
          status: "done",
        });
      } else {
        task = await this.writeTask(location.project, {
          ...base,
          status: "open",
          completing: true,
        });
      }
      await this.events.append("task.advanced", actor.name, {
        taskId: task.id,
        project: location.project,
        from: stage.id,
        to: next?.id ?? null,
        note: args.note ?? null,
      });
      if (task.status === "done") {
        await this.events.append("task.completed", actor.name, {
          taskId: task.id,
          project: location.project,
          createdBy: task.createdBy,
          effect: task.onDone,
        });
        for (const name of new Set(task.stages.flatMap((s) => s.completedBy ?? []))) {
          await this.refreshMember(name);
        }
      } else if (task.completing) {
        await this.events.append("task.completing", actor.name, {
          taskId: task.id,
          project: location.project,
          effect: task.onDone,
        });
      }
      await this.refreshMember(actor.name);
      return task;
    });
  }

  /**
   * Reshapes a task's plan from the current stage onward while nobody holds it, and after it
   * otherwise. Any member of the project may plan; changes that touch a gate, and the completion
   * effect, are the user's, the steward's, and the concierge's.
   */
  async planTask(actor: Actor, input: VerbInput<"plan_task">): Promise<Task> {
    const args = VerbInputs.plan_task.parse(input);
    await this.authorize(actor, "plan_task");
    return this.mutex.run(async () => {
      const location = await this.findTask(args.task_id);
      const current = location.task;
      this.assertInPlay(current);
      const planner = PLANNING_ROLES.includes(actor.role);
      if (!planner) {
        const agent = await this.readAgent(actor.name);
        if (!agent.memberships.includes(current.project)) {
          throw new BoardError(
            "FORBIDDEN",
            `${actor.name} is not a member of ${current.project}; join it first`,
          );
        }
      }
      const index = stageIndex(current, current.stage);
      const from = current.status === "open" ? index : index + 1;
      const ahead = current.stages.slice(from);
      const aheadById = new Map(ahead.map((stage) => [stage.id, stage]));
      const seen = new Set<StageId>();
      let seq = current.stageSeq;
      const replanned: Stage[] = [];
      for (const edit of args.stages) {
        if (edit.id === undefined) {
          seq += 1;
          replanned.push(stageFrom(edit, `s${seq}`));
          continue;
        }
        const existing = aheadById.get(edit.id);
        if (existing === undefined) {
          throw new BoardError(
            "VALIDATION",
            `stage ${edit.id} is not ahead of the current stage, so plan_task cannot keep it`,
          );
        }
        if (seen.has(edit.id)) {
          throw new BoardError("VALIDATION", `stage ${edit.id} appears twice`);
        }
        seen.add(edit.id);
        replanned.push(restage(existing, edit));
      }
      if (from === index && replanned.length === 0) {
        throw new BoardError(
          "VALIDATION",
          "the current stage is waiting: keep it or give its replacement, or abandon the task",
        );
      }
      const onDone = args.on_done ?? current.onDone;
      const guarded = gateChanges(ahead, replanned);
      if (onDone !== current.onDone) {
        guarded.push("change the completion effect");
        assertLandsByPullRequest(
          onDone,
          (await this.readProject(current.project)).repo,
          `project ${current.project}`,
        );
      }
      if (guarded.length > 0) {
        this.assertMayGate(actor, guarded.join(", "));
      }
      await this.validateAssignees(current.project, replanned);
      const stages = [...current.stages.slice(0, from), ...replanned];
      const now = stages[index];
      if (now === undefined) {
        throw new BoardError("VALIDATION", "a plan needs at least one stage");
      }
      const ts = this.now().toISOString();
      const currentChanged = now.id !== current.stage;
      const task = await this.writeTask(location.project, {
        ...current,
        stages,
        stage: now.id,
        stageSeq: seq,
        onDone,
        updatedAt: ts,
        ...(currentChanged ? { stageSince: ts } : {}),
      });
      await this.events.append("task.planned", actor.name, {
        taskId: task.id,
        project: location.project,
        stage: task.stage,
        currentChanged,
        stages: task.stages.map((stage) => stage.id),
      });
      return task;
    });
  }

  /** Moves a task back to an earlier stage, abandons it, posts a note to its thread, or sets its blockers. */
  async updateTask(actor: Actor, input: VerbInput<"update_task">): Promise<Task> {
    const args = VerbInputs.update_task.parse(input);
    await this.authorize(actor, "update_task");
    return this.mutex.run(async () => {
      const location = await this.findTask(args.task_id);
      const current = location.task;
      const now = this.now();
      const ts = now.toISOString();
      let next: Task = { ...current, updatedAt: ts };
      let moved: { from: StageId; to: StageId } | null = null;

      if (args.status !== undefined || args.stage !== undefined) {
        this.assertInPlay(current);
      }
      if (args.status === "abandoned") {
        const mayAbandon =
          current.claimedBy === actor.name ||
          current.createdBy === actor.name ||
          PLANNING_ROLES.includes(actor.role);
        if (!mayAbandon) {
          throw new BoardError(
            "FORBIDDEN",
            "only the holder, the creator, the user, the steward, or the concierge may abandon a task",
          );
        }
        this.assertNoTurnCut(
          actor,
          `task ${current.id} cannot be abandoned`,
          (turn) => turn.thread === current.id,
        );
        next = {
          ...next,
          status: "abandoned",
          claimedBy: undefined,
          leaseExpiresAt: undefined,
          returned: undefined,
        };
      } else if (args.stage !== undefined) {
        const at = stageIndex(current, current.stage);
        const to = stageIndex(current, args.stage);
        if (to < 0) {
          throw new BoardError("NOT_FOUND", `task ${current.id} has no stage ${args.stage}`);
        }
        if (to >= at) {
          throw new BoardError(
            "VALIDATION",
            "update_task moves a task back to an earlier stage; advance_task moves it forward",
          );
        }
        if (current.claimedBy !== actor.name && !PLANNING_ROLES.includes(actor.role)) {
          throw new BoardError(
            "FORBIDDEN",
            "only the holder of the current stage, the user, the steward, or the concierge may send a task back",
          );
        }
        next = {
          ...next,
          status: "open",
          claimedBy: undefined,
          leaseExpiresAt: undefined,
          stage: args.stage,
          stageSince: ts,
          stages: current.stages.map((stage, i) =>
            i >= to && i <= at ? reopenStage(stage) : stage,
          ),
          returned: { from: current.stage, by: actor.name, at: ts },
        };
        moved = { from: current.stage, to: args.stage };
      }
      if (args.blocked_by !== undefined) {
        for (const id of args.blocked_by) {
          if (id === current.id) {
            throw new BoardError("VALIDATION", `task ${current.id} cannot be blocked by itself`);
          }
          await this.findTask(id);
        }
        next = { ...next, blockedBy: [...args.blocked_by] };
      }
      if (args.pull_request !== undefined) {
        next = {
          ...next,
          pullRequest: await this.pullRequestLink(actor, current, args.pull_request),
        };
      }
      // Posted before the task is written, since an abandoned task closes its thread.
      if (args.note !== undefined) {
        const step: TaskStep | undefined =
          moved !== null
            ? { action: "returned", stage: moved.from, to: moved.to }
            : next.status === "abandoned"
              ? { action: "abandoned", stage: current.stage, to: null }
              : undefined;
        await this.postTaskNote(actor.name, current, args.note, step);
      }
      if (next.status === "claimed" && next.claimedBy === actor.name) {
        next = { ...next, leaseExpiresAt: this.leaseEnd(now) };
      }

      const task =
        next.status === "abandoned"
          ? await this.writeEndedTask(actor.name, location.project, next)
          : await this.writeTask(location.project, next);
      if (current.claimedBy !== undefined && task.claimedBy !== current.claimedBy) {
        await this.refreshMember(current.claimedBy);
      }
      if (moved !== null) {
        await this.events.append("task.moved", actor.name, {
          taskId: task.id,
          project: location.project,
          from: moved.from,
          to: moved.to,
          note: args.note ?? null,
        });
      } else {
        await this.events.append("task.updated", actor.name, {
          taskId: task.id,
          project: location.project,
          from: current.status,
          to: task.status,
          note: args.note ?? null,
          ...(args.blocked_by === undefined
            ? {}
            : { blockedBy: task.blockedBy, previousBlockedBy: current.blockedBy }),
          ...(args.pull_request === undefined
            ? {}
            : { pullRequest: task.pullRequest?.url ?? null }),
        });
      }
      return task;
    });
  }

  /**
   * The pull request a task is linked to, or none for `null`: one on the repository of its project,
   * by a member of the project or a planner, while the task is in play and before it lands.
   */
  private async pullRequestLink(
    actor: Actor,
    task: Task,
    link: NonNullable<VerbArgs<"update_task">["pull_request"]> | null,
  ): Promise<Task["pullRequest"]> {
    this.assertInPlay(task);
    if (task.completing) {
      throw new BoardError(
        "INVALID_STATE",
        `task ${task.id} is landing, so its pull request no longer changes`,
      );
    }
    if (!PLANNING_ROLES.includes(actor.role)) {
      const agent = await this.readAgent(actor.name);
      if (!agent.memberships.includes(task.project)) {
        throw new BoardError("FORBIDDEN", `${actor.name} is not a member of ${task.project}`);
      }
    }
    if (link === null) {
      return undefined;
    }
    const project = await this.readProject(task.project);
    const repository = githubRepository(project.repo);
    const named = parsePullRequestUrl(link.url);
    if (repository === null || named === null || !sameRepository(repository, named)) {
      throw new BoardError(
        "VALIDATION",
        `${link.url} is not a pull request of ${project.slug}'s repository${project.repo === null ? ", since it has no remote" : ` at ${project.repo}`}`,
      );
    }
    return PullRequestLinkSchema.parse({
      url: link.url,
      number: named.number,
      ...(link.merge_subject === undefined ? {} : { subject: link.merge_subject }),
      ...(link.merge_body === undefined ? {} : { body: link.merge_body }),
      linkedBy: actor.name,
      linkedAt: this.now().toISOString(),
    });
  }

  async getTask(actor: Actor, input: VerbInput<"get_task">): Promise<TaskWithThread> {
    const args = VerbInputs.get_task.parse(input);
    await this.authorize(actor, "get_task");
    const { task } = await this.findTask(args.task_id);
    const found = await this.tryFindThread(task.id);
    const messages =
      found === null
        ? []
        : await this.readMessagesIn(this.paths.threadMessages(found.threads, task.id), null);
    return { ...task, messages };
  }

  async subscribe(actor: Actor, input: VerbInput<"subscribe">): Promise<Agent> {
    const args = VerbInputs.subscribe.parse(input);
    await this.authorize(actor, "subscribe");
    return this.mutex.run(async () => {
      await this.assertChannelOpen(args.channel);
      const agent = await this.updateAgent(actor.name, (a) => ({
        ...a,
        subscriptions: [...new Set([...a.subscriptions, args.channel])],
      }));
      await this.refreshMember(actor.name);
      await this.events.append("subscription.changed", actor.name, {
        channel: args.channel,
        subscribed: true,
      });
      return agent;
    });
  }

  async unsubscribe(actor: Actor, input: VerbInput<"unsubscribe">): Promise<Agent> {
    const args = VerbInputs.unsubscribe.parse(input);
    await this.authorize(actor, "unsubscribe");
    return this.mutex.run(async () => {
      const agent = await this.updateAgent(actor.name, (a) => ({
        ...a,
        subscriptions: a.subscriptions.filter((ref) => ref !== args.channel),
      }));
      await this.refreshMember(actor.name);
      await this.events.append("subscription.changed", actor.name, {
        channel: args.channel,
        subscribed: false,
      });
      return agent;
    });
  }

  async propose(actor: Actor, input: VerbInput<"propose">): Promise<Proposal> {
    const args = VerbInputs.propose.parse(input);
    await this.authorize(actor, "propose");
    const schema = ProposalCharterSchemas[args.kind];
    const parsed = schema.safeParse(args.charter);
    if (!parsed.success) {
      throw new BoardError("VALIDATION", `invalid ${args.kind} charter: ${parsed.error.message}`);
    }
    return this.mutex.run(async () => {
      let proposal: Proposal = {
        ...ProposalFrontmatterSchema.parse({
          id: this.newId(),
          kind: args.kind,
          proposedBy: actor.name,
          status: "proposed",
          createdAt: this.now().toISOString(),
          ...(actor.scope === undefined
            ? {}
            : {
                filedFrom: {
                  scope: actor.scope,
                  ...(actor.thread === undefined ? {} : { thread: actor.thread }),
                  ...(actor.channel === undefined ? {} : { channel: actor.channel }),
                  ...(actor.place === undefined ? {} : { place: actor.place }),
                },
              }),
          charter: parsed.data,
        }),
        body: args.rationale,
      };
      // What approval would provision must be possible now, so nobody decides a doomed proposal.
      await this.validateProvision(proposal.kind, proposal.charter);
      // A skill's folder reaches the board when the proposer's turn ends and its runner pushes the
      // home; filed outside a turn, it is in the home already or never will be.
      const skill = skillFolderOf(proposal);
      if (skill !== null && proposal.filedFrom === undefined) {
        const taken = await this.takeSkillFolderUnlocked(proposal, skill);
        if (typeof taken === "string") {
          throw new BoardError("VALIDATION", taken);
        }
        proposal = { ...proposal, skillFiles: taken };
      }
      await this.writeProposal(proposal);
      await this.events.append("proposal.created", actor.name, {
        proposalId: proposal.id,
        kind: proposal.kind,
      });
      // The proposal's thread opens with its pitch, and its decision is posted there too.
      const thread = await this.openThreadUnlocked(
        actor.name,
        this.proposalThreadOpening(proposal),
      );
      const rationale = args.rationale.trim();
      await this.appendThreadMessage(
        actor.name,
        thread.id,
        `Proposal ${proposal.id}: ${asSentence(describeCharter(proposal.kind, proposal.charter))}${
          rationale.length === 0 ? "" : `\n\n${rationale}`
        }`,
      );
      return proposal;
    });
  }

  async approve(actor: Actor, input: VerbInput<"approve">): Promise<Decision> {
    const args = VerbInputs.approve.parse(input);
    await this.authorize(actor, "approve");
    return this.decide(actor, args.proposal_id, "approved", args.reason);
  }

  async reject(actor: Actor, input: VerbInput<"reject">): Promise<Decision> {
    const args = VerbInputs.reject.parse(input);
    await this.authorize(actor, "reject");
    return this.decide(actor, args.proposal_id, "rejected", args.reason);
  }

  /** Creates a project with its default channels. */
  async createProject(actor: Actor, input: VerbInput<"create_project">): Promise<Project> {
    const args = VerbInputs.create_project.parse(input);
    await this.authorize(actor, "create_project");
    return this.mutex.run(() =>
      this.createProjectUnlocked(actor.name, {
        slug: args.slug,
        ...(args.name === undefined ? {} : { name: args.name }),
        repo: args.repo,
        defaultBranch: args.default_branch,
        ...(args.on_done === undefined ? {} : { onDone: args.on_done }),
      }),
    );
  }

  /**
   * Sets a project's completion effect, display name, or default branch, any of them at once. The
   * slug stays: addresses, channel references, branches, and runners' directories all carry it. A
   * new default branch the project's repository lacks is made by its runner before the next turn.
   */
  async configureProject(actor: Actor, input: VerbInput<"configure_project">): Promise<Project> {
    const args = VerbInputs.configure_project.parse(input);
    await this.authorize(actor, "configure_project");
    if (
      args.on_done === undefined &&
      args.name === undefined &&
      args.default_branch === undefined
    ) {
      throw new BoardError(
        "VALIDATION",
        "configure_project needs on_done, name, or default_branch",
      );
    }
    return this.mutex.run(async () => {
      const previous = await this.readActiveProject(args.project);
      if (args.on_done !== undefined) {
        assertLandsByPullRequest(args.on_done, previous.repo, `project ${previous.slug}`);
      }
      const project = await this.updateProject(args.project, (current) => ({
        ...current,
        ...(args.on_done === undefined ? {} : { onDone: args.on_done }),
        ...(args.name === undefined ? {} : { name: args.name }),
        ...(args.default_branch === undefined ? {} : { defaultBranch: args.default_branch }),
      }));
      await this.events.append("project.configured", actor.name, {
        slug: project.slug,
        onDone: project.onDone,
        name: project.name,
        defaultBranch: project.defaultBranch,
        ...(project.name === previous.name ? {} : { previousName: previous.name }),
        ...(project.defaultBranch === previous.defaultBranch
          ? {}
          : { previousDefaultBranch: previous.defaultBranch }),
      });
      return project;
    });
  }

  /** Archives a project directly: the user's verb for now, and what an approved archive proposal runs. */
  async archiveProject(actor: Actor, input: VerbInput<"archive_project">): Promise<Project> {
    const args = VerbInputs.archive_project.parse(input);
    await this.authorize(actor, "archive_project");
    return this.mutex.run(async () => {
      await this.validateArchive(args.project);
      await this.assertProjectQuiet(actor, args.project);
      return (await this.archiveUnlocked(actor.name, args.project, args.reason, {})).project;
    });
  }

  /**
   * A citizen joins a project itself, or a reallocating role adds it. The pair gets its project
   * directory now and, through the `agent.joined` event, an onboarding turn.
   */
  /**
   * A member follows the project's general from the start; the result names the project's other
   * open channels, which it subscribes to when its work there needs them.
   */
  async joinProject(actor: Actor, input: VerbInput<"join_project">): Promise<JoinedProject> {
    const args = VerbInputs.join_project.parse(input);
    await this.authorize(actor, "join_project");
    const target = args.agent ?? actor.name;
    this.assertMayReallocate(actor, target);
    return this.mutex.run(async () => {
      await this.readActiveProject(args.project);
      const current = await this.readAgent(target);
      if (current.status !== "active") {
        throw new BoardError("INVALID_STATE", `${target} is retired`);
      }
      if (current.memberships.includes(args.project)) {
        return { ...current, otherChannels: await this.otherChannels(args.project, current) };
      }
      await this.assertMayJoinProjects(target, current.role);
      const agent = await this.updateAgent(target, (a) => ({
        ...a,
        memberships: [...a.memberships, args.project],
        subscriptions: [...new Set([...a.subscriptions, channelRef(args.project, "general")])],
      }));
      await this.ensureAgentProject(target, args.project);
      await this.updateProject(args.project, (project) => ({
        ...project,
        members: [...new Set([...project.members, target])],
      }));
      await this.refreshMember(target);
      await this.events.append("agent.joined", actor.name, {
        name: target,
        project: args.project,
        cli: agent.cli,
      });
      return { ...agent, otherChannels: await this.otherChannels(args.project, agent) };
    });
  }

  /** The open channels of a project a citizen does not follow. */
  private async otherChannels(project: Name, agent: Agent): Promise<ChannelRef[]> {
    return (await this.readProject(project)).channels
      .map((name) => channelRef(project, name))
      .filter((ref) => !agent.subscriptions.includes(ref));
  }

  async leaveProject(actor: Actor, input: VerbInput<"leave_project">): Promise<Agent> {
    const args = VerbInputs.leave_project.parse(input);
    await this.authorize(actor, "leave_project");
    const target = args.agent ?? actor.name;
    this.assertMayReallocate(actor, target);
    return this.mutex.run(async () => {
      await this.readProject(args.project);
      const current = await this.readAgent(target);
      if (!current.memberships.includes(args.project)) {
        return current;
      }
      const released: Ulid[] = [];
      for (const task of await this.heldClaims(target)) {
        if (task.project !== args.project) {
          continue;
        }
        await this.writeTask(task.project, {
          ...task,
          status: "open",
          claimedBy: undefined,
          leaseExpiresAt: undefined,
          stageSince: this.now().toISOString(),
          updatedAt: this.now().toISOString(),
        });
        await this.events.append("task.released", actor.name, {
          taskId: task.id,
          project: task.project,
          releasedFrom: target,
          reason: "left the project",
        });
        released.push(task.id);
      }
      const agent = await this.updateAgent(target, (a) => ({
        ...a,
        memberships: a.memberships.filter((slug) => slug !== args.project),
        subscriptions: a.subscriptions.filter(
          (ref) => parseChannelRef(ref).project !== args.project,
        ),
      }));
      await this.updateProject(args.project, (project) => ({
        ...project,
        members: project.members.filter((member) => member !== target),
      }));
      await this.refreshMember(target);
      await this.endCronsUnlocked(
        actor.name,
        `${target} left ${args.project}`,
        (cron) => cron.agent === target && cron.scope === args.project,
      );
      await this.events.append("agent.left", actor.name, {
        name: target,
        project: args.project,
        releasedTasks: released,
      });
      return agent;
    });
  }

  // ---------------------------------------------------------------------------------------------
  // Runtime support for the scheduler and runners: dispatch, wakes, turns, sessions, state
  // ---------------------------------------------------------------------------------------------

  /** Dispatches any verb by name. Shared by the HTTP route and the MCP endpoint. */
  async invoke(actor: Actor, verb: VerbName, input: unknown): Promise<unknown> {
    switch (verb) {
      case "post_message":
        return this.postMessage(actor, VerbInputs.post_message.parse(input));
      case "read_inbox":
        return this.readDigest(actor, VerbInputs.read_inbox.parse(input));
      case "search":
        return this.search(actor, VerbInputs.search.parse(input));
      case "open_thread":
        return this.openThread(actor, VerbInputs.open_thread.parse(input));
      case "close_thread":
        return this.closeThread(actor, VerbInputs.close_thread.parse(input));
      case "create_task":
        return this.createTask(actor, VerbInputs.create_task.parse(input));
      case "claim_task":
        return this.claimTask(actor, VerbInputs.claim_task.parse(input));
      case "release_task":
        return this.releaseTask(actor, VerbInputs.release_task.parse(input));
      case "update_task":
        return this.updateTask(actor, VerbInputs.update_task.parse(input));
      case "get_task":
        return this.getTask(actor, VerbInputs.get_task.parse(input));
      case "subscribe":
        return this.subscribe(actor, VerbInputs.subscribe.parse(input));
      case "unsubscribe":
        return this.unsubscribe(actor, VerbInputs.unsubscribe.parse(input));
      case "propose":
        return this.propose(actor, VerbInputs.propose.parse(input));
      case "approve":
        return this.approve(actor, VerbInputs.approve.parse(input));
      case "reject":
        return this.reject(actor, VerbInputs.reject.parse(input));
      case "create_project":
        return this.createProject(actor, VerbInputs.create_project.parse(input));
      case "join_project":
        return this.joinProject(actor, VerbInputs.join_project.parse(input));
      case "leave_project":
        return this.leaveProject(actor, VerbInputs.leave_project.parse(input));
      case "write_knowledge":
        return this.writeKnowledge(actor, VerbInputs.write_knowledge.parse(input));
      case "remove_knowledge":
        return this.removeKnowledge(actor, VerbInputs.remove_knowledge.parse(input));
      case "remove_skill":
        return this.removeSkill(actor, VerbInputs.remove_skill.parse(input));
      case "plan_task":
        return this.planTask(actor, VerbInputs.plan_task.parse(input));
      case "advance_task":
        return this.advanceTask(actor, VerbInputs.advance_task.parse(input));
      case "configure_project":
        return this.configureProject(actor, VerbInputs.configure_project.parse(input));
      case "archive_project":
        return this.archiveProject(actor, VerbInputs.archive_project.parse(input));
      case "create_channel":
        return this.createChannel(actor, VerbInputs.create_channel.parse(input));
      case "archive_channel":
        return this.archiveChannel(actor, VerbInputs.archive_channel.parse(input));
      case "update_dashboard":
        return this.updateDashboard(actor, VerbInputs.update_dashboard.parse(input));
      case "create_cron":
        return this.createCron(actor, VerbInputs.create_cron.parse(input));
      case "update_cron":
        return this.updateCron(actor, VerbInputs.update_cron.parse(input));
      case "remove_cron":
        return this.removeCron(actor, VerbInputs.remove_cron.parse(input));
      case "upload_image":
        return this.uploadImage(actor, VerbInputs.upload_image.parse(input));
      case "read_image":
        return this.openImage(actor, VerbInputs.read_image.parse(input));
      default:
        throw new BoardError("VALIDATION", `unknown verb ${String(verb)}`);
    }
  }

  /** The admin CLI's manual wake. It becomes a `wake.requested` event the scheduler consumes. */
  async requestWake(actor: Actor, input: WakeRequestInput): Promise<BoardLogEvent> {
    this.assertAdmin(actor);
    const args = WakeRequestSchema.parse(input);
    const agent = await this.readAgent(args.agent);
    if (args.project !== SOCIETY_SCOPE) {
      await this.readProject(args.project);
      if (!agent.memberships.includes(args.project)) {
        throw new BoardError("VALIDATION", `${args.agent} is not a member of ${args.project}`);
      }
    }
    return this.mutex.run(() =>
      this.events.append("wake.requested", actor.name, {
        agent: args.agent,
        project: args.project,
        reason: args.reason,
        kind: args.kind,
      }),
    );
  }

  async projectMembers(project: Name): Promise<Agent[]> {
    const agents = await this.listAgents();
    return agents.filter(
      (agent) => agent.status === "active" && agent.memberships.includes(project),
    );
  }

  async membersWithRole(project: Name, role: Name): Promise<Agent[]> {
    return (await this.projectMembers(project)).filter((agent) => agent.role === role);
  }

  /** Tasks an agent currently holds, across every project. */
  async heldClaims(agent: Name): Promise<Task[]> {
    const held: Task[] = [];
    for (const project of await listDirs(this.paths.projects())) {
      for (const task of await this.listTasks(project)) {
        if (task.status === "claimed" && task.claimedBy === agent) {
          held.push(task);
        }
      }
    }
    return held;
  }

  async openTasks(project: Name): Promise<Task[]> {
    return (await this.listTasks(project)).filter(
      (task) => task.status === "open" && !task.completing,
    );
  }

  async readAgentRoleBody(agent: Name): Promise<string> {
    const file = this.paths.agentRole(agent);
    return (await exists(file))
      ? (await readMarkdown(file, z.record(z.string(), z.unknown()))).body
      : "";
  }

  /**
   * Six measures of how the society works over a window, from the metrics index, so that no answer
   * reads the log or a transcript; `activeSignals` says which blocked tasks are blocked still. The
   * tasks it names are read once each, and again once written. The index counts each event as it
   * is appended, a task finished, sent back, or blocked while others are read included, so the
   * tasks it names are looked at again after each read until none is new, and the answer follows
   * the last look with no wait between.
   */
  async metrics(
    window: MetricsWindow,
    activeSignals: ReadonlySet<string> = new Set(),
  ): Promise<Metrics> {
    const index = await this.indexMetrics();
    const now = this.now();
    const citizens = [];
    for (const agent of await this.listAgents()) {
      if (agent.cli !== null) {
        citizens.push({ name: agent.name, role: agent.role, memberships: agent.memberships });
      }
    }
    const tasks: Task[] = [];
    const read = new Set<string>();
    let unread = [...index.tasksRead(window, now)];
    while (unread.length > 0) {
      for (const id of unread) {
        read.add(id);
        const task = await this.metricsTask(id);
        if (task !== null) {
          tasks.push(task);
        }
      }
      unread = [...index.tasksRead(window, now)].filter((id) => !read.has(id));
    }
    return index.answer({ tasks, citizens, activeSignals, window, now });
  }

  /**
   * The metrics index, which answers the metrics, the citizens' tokens, the signals, and which
   * turns a citizen's history lists: seeded once from the whole event log on first use, as the
   * server does at its start, then kept up by each event this process appends. The server logs
   * every event a measure or the tokens count, every signal, and every turn's start and end,
   * itself; one another process appended would count from the next seed. A
   * turn ended before ends carried their board actions has its transcript read once, here,
   * through the same cache as the counters' seed. A seed that fails is tried again by the next
   * call.
   */
  indexMetrics(): Promise<MetricsIndex> {
    this.metricsIndex ??= this.seedMetrics().catch((error: unknown) => {
      this.metricsIndex = null;
      throw error;
    });
    return this.metricsIndex;
  }

  /**
   * The read index, which answers the reads of threads, channels, and messages: every message, every
   * thread record, and every task's project, seeded once from the files, as the server does at its
   * start, then kept up by the writes of this process, each right after its file is written and
   * still under the write lock. Until it is seeded, those reads read the files, as a process that
   * never seeds, such as the admin CLI's, always does. Writes made while it is seeded wait in a list
   * it takes once it has read the files, a message once by its id and a thread's record as last
   * written. What another process writes, or a hand on the data directory, is read at the next seed.
   * A seed that fails is tried again by the next call.
   */
  indexReads(): Promise<void> {
    this.readsSeed ??= this.seedReads().catch((error: unknown) => {
      this.readsSeed = null;
      throw error;
    });
    return this.readsSeed;
  }

  private async seedReads(): Promise<void> {
    const waiting: ReadIndexWrite[] = [];
    this.readsWaiting = waiting;
    try {
      const index = new ReadIndex();
      // The same folders and regular files the reads without an index list and read.
      for await (const dir of this.messageDirs()) {
        for (const message of await this.readMessageFiles(dir, null)) {
          index.addMessage(dir, message);
        }
      }
      for (const threads of await this.threadScopes()) {
        for (const file of await listFiles(threads)) {
          const doc = await readMarkdown(path.join(threads, file), ThreadFrontmatterSchema);
          index.setThread(threads, { ...doc.data, body: doc.body }, true);
        }
      }
      for (const project of await listDirs(this.paths.projects())) {
        for (const file of await listFiles(this.paths.tasks(project))) {
          index.setTask(file.slice(0, -".md".length), project, true);
        }
      }
      for (const write of waiting) {
        index.apply(write);
      }
      this.reads = index;
    } finally {
      this.readsWaiting = null;
    }
  }

  /** Hands a write the reads answer from to the read index, or to its seed while that runs. */
  private noteRead(write: ReadIndexWrite): void {
    if (this.reads !== null) {
      this.reads.apply(write);
    } else {
      this.readsWaiting?.push(write);
    }
  }

  private async seedMetrics(): Promise<MetricsIndex> {
    const actions = new Map<string, number | null>();
    const index = new MetricsIndex((turnId) => actions.get(turnId));
    // Events appended while the log is read wait, and count once unless the read held them.
    let waiting: BoardEvent[] | null = [];
    const stop = this.events.onAppend((event) => {
      if (waiting === null) {
        index.add(event);
      } else {
        waiting.push(event);
      }
    });
    try {
      const events = await this.events.readSince(null, Number.MAX_SAFE_INTEGER);
      for (const event of events) {
        const turnId = MetricsIndex.transcriptToRead(event);
        if (turnId !== null) {
          actions.set(turnId, await this.turnActions(event.actor, turnId));
        }
      }
      const seen = new Set<string>();
      for (const event of events) {
        seen.add(event.id);
        index.add(event);
      }
      for (const event of waiting) {
        if (!seen.has(event.id)) {
          index.add(event);
        }
      }
      waiting = null;
      // Ends appended from here on carry their board actions, or kept no transcript.
      actions.clear();
      return index;
    } catch (error) {
      stop();
      throw error;
    }
  }

  /** A task the metrics name by its id, or null when no project holds one. */
  private async metricsTask(id: string): Promise<Task | null> {
    const known = this.metricsTasks.get(id);
    if (known !== undefined) {
      return known;
    }
    const writes = this.taskWrites;
    const ulid = UlidSchema.safeParse(id);
    const task = ulid.success
      ? await this.findTask(ulid.data).then(
          (found) => found.task,
          (error: unknown) => {
            if (error instanceof BoardError && error.code === "NOT_FOUND") {
              return null;
            }
            throw error;
          },
        )
      : null;
    // A task written while it was read may have been read before the write.
    if (writes === this.taskWrites) {
      this.metricsTasks.set(id, task);
    }
    return task;
  }

  /**
   * Each citizen's finished turns over a window and the tokens of those that counted them, from
   * the metrics index, which keeps every turn's end the event log holds, whatever runner it ran
   * on, so that no answer reads the log.
   */
  async tokenUse(window: MetricsWindow): Promise<TokenUse> {
    const index = await this.indexMetrics();
    return index.tokenUse(window, this.now());
  }

  /**
   * Every finished turn, send-back, and mention's wake counted for Prometheus: seeded once from
   * the whole event log, then moved by each event this process appends, so reading the counts never
   * reads the log. The server logs every turn's end and send-back, and every post, turn start, and
   * steer, itself; one another process appended would count from the next seed. A turn ended before ends carried their board actions has its
   * transcript read once, here, for the idle count. Mentions are matched with the citizens of
   * the seed, as the Metrics view matches them with today's, and from then on with those of when
   * each is posted. The turns running are those `watchTurns` gives at each read, never a start
   * the log holds without an end.
   */
  async countTurns(): Promise<TurnCounters> {
    const clis = new Map<string, CliKind | null>();
    const actions = new Map<string, number | null>();
    const roster = new Map<string, MatchingCitizen>();
    this.mentionRoster = roster;
    const counters = new TurnCounters(
      (agent) => clis.get(agent) ?? null,
      (turnId) => actions.get(turnId),
      roster,
      () => this.turnsInFlight(),
    );
    // Ends appended while the log is read wait, and count once unless the read held them.
    let waiting: BoardEvent[] | null = [];
    this.events.onAppend((event) => {
      if (waiting === null) {
        counters.add(event);
      } else {
        waiting.push(event);
      }
    });
    const events = await this.events.readSince(null, Number.MAX_SAFE_INTEGER);
    const agents = await this.listAgents();
    // An end logged before ends named their CLI came before every switch of one, so it ran on the
    // CLI its citizen had before its first switch, logged with that switch, or else on its record's.
    const firstClis = new Map<string, CliKind>();
    for (const event of [...events, ...waiting]) {
      const switched =
        event.type === "agent.configured" ? CliSwitchSchema.safeParse(event.payload) : null;
      if (switched?.success === true && !firstClis.has(switched.data.agent)) {
        firstClis.set(switched.data.agent, switched.data.previous.cli);
      }
    }
    for (const agent of agents) {
      clis.set(agent.name, firstClis.get(agent.name) ?? agent.cli);
      // A record written while the list was read is in the roster already, and newer.
      if (agent.cli !== null && !roster.has(agent.name)) {
        roster.set(agent.name, { name: agent.name, memberships: agent.memberships });
      }
    }
    // Ends appended from here on carry their board actions, so only the ends read need these.
    for (const event of events) {
      const turnId = transcriptToRead(event);
      if (turnId !== null) {
        actions.set(turnId, await this.turnActions(event.actor, turnId));
      }
    }
    const seen = new Set<string>();
    for (const event of events) {
      seen.add(event.id);
      counters.add(event);
    }
    for (const event of waiting) {
      if (!seen.has(event.id)) {
        counters.add(event);
      }
    }
    waiting = null;
    return counters;
  }

  /** The board actions a finished turn took, from its transcript; null when it kept none. */
  private async turnActions(agent: Name, turnId: string): Promise<number | null> {
    // A transcript is written before its turn's end is logged and never changes after.
    const known = this.actionCounts.get(turnId);
    if (known !== undefined) {
      return known;
    }
    const count = await this.readTranscript(agent, turnId).then(boardActionsIn, () => null);
    this.actionCounts.set(turnId, count);
    return count;
  }

  /** The steps of one finished turn, as the runner handed them over when it ended. */
  async readTranscript(agent: Name, turnId: string): Promise<TranscriptEntry[]> {
    // The id names a file, so only a ULID may reach the path.
    const id = UlidSchema.safeParse(turnId);
    const file = id.success ? this.paths.agentTranscript(agent, id.data) : null;
    if (file === null || !(await exists(file))) {
      throw new BoardError("NOT_FOUND", `no transcript of turn ${turnId} for ${agent}`);
    }
    const entries: TranscriptEntry[] = [];
    for (const line of (await readFile(file, "utf8")).split("\n")) {
      if (line.trim() === "") continue;
      const parsed = TranscriptEntrySchema.safeParse(JSON.parse(line));
      if (parsed.success) entries.push(parsed.data);
    }
    return entries;
  }

  async readMemoryCore(agent: Name): Promise<string> {
    const file = this.paths.agentMemoryCore(agent);
    return (await exists(file)) ? (await readLooseMarkdown(file)).body : "";
  }

  /**
   * Whether a citizen has written its memory/core.md and its profile.md: each holds more than the
   * template the board wrote when the citizen was added.
   */
  async readHomeWritten(agent: Name): Promise<{ memory: boolean; profile: boolean }> {
    return {
      memory: writtenPast(await this.readMemoryCore(agent), MEMORY_CORE_TEMPLATE),
      profile: writtenPast(await this.readProfile(agent), PROFILE_TEMPLATE),
    };
  }

  /**
   * Moves a conversation's cursor forward to `cursor` once a turn there has delivered up to it. It
   * never moves back, so a turn that ends after a later one in the same conversation cannot rewind it.
   * `part` names the conversation beside the scope's home: a thread's id or `#channel`.
   */
  async setDigestCursor(
    agent: Name,
    scope: Name,
    cursor: Ulid | null,
    part?: string,
  ): Promise<void> {
    await this.mutex.run(async () => {
      if (cursor === null) {
        return;
      }
      const cursors = await this.readCursors(agent);
      const current = cursorOf(cursors, scope, part ?? null);
      const news = newsStart(cursors);
      // A general conversation's turn read the news up to where it read everything else.
      const readNews = part === undefined && (news === null || cursor > news);
      if (current !== null && cursor <= current && !readNews) {
        return;
      }
      await writeJson(this.paths.agentCursors(agent), {
        ...cursors,
        scopes:
          current !== null && cursor <= current
            ? cursors.scopes
            : { ...cursors.scopes, [conversationKey(scope, part ?? null)]: cursor },
        ...(readNews ? { news: cursor } : {}),
      });
    });
  }

  /** Where a conversation's digest resumes: the newest message a turn there was shown. */
  async digestCursor(agent: Name, scope: Name, part?: string): Promise<Ulid | null> {
    return this.mutex.run(async () => cursorOf(await this.readCursors(agent), scope, part ?? null));
  }

  /** Records that a running turn took posts delivered into it, which wake latency counts to. */
  async recordSteered(input: {
    turnId: Ulid;
    agent: Name;
    project: Name;
    thread?: Ulid | undefined;
    channel?: Name | undefined;
    place?: Name | undefined;
    messages: readonly Ulid[];
  }): Promise<void> {
    await this.mutex.run(async () => {
      await this.events.append("turn.steered", input.agent, {
        turnId: input.turnId,
        project: input.project,
        ...(input.thread === undefined ? {} : { thread: input.thread }),
        ...(input.channel === undefined ? {} : { channel: input.channel }),
        ...(input.place === undefined ? {} : { place: input.place }),
        messages: [...input.messages],
      });
    });
  }

  /**
   * Where a conversation's session ids and last turn are kept: the scope's home, or beside it a
   * thread's, a channel's, or a project's, named by `part` as `conversationPart` gives it.
   */
  private sessionDir(agent: Name, scope: Name, part?: string): string {
    return part === undefined
      ? this.paths.agentProject(agent, scope)
      : this.paths.agentConversation(agent, scope, part);
  }

  async readSessions(agent: Name, project: Name, part?: string): Promise<SessionsFile> {
    const file = path.join(this.sessionDir(agent, project, part), "sessions.json");
    return (await exists(file)) ? readJson(file, SessionsFileSchema) : {};
  }

  /**
   * Records a conversation's session for a CLI and the runner it began on. A session started on
   * another runner replaces the record, since sessions do not move between machines.
   */
  async writeSession(
    agent: Name,
    project: Name,
    cli: CliKind,
    sessionId: string,
    runner: Name,
    part?: string,
  ): Promise<void> {
    await this.mutex.run(async () => {
      const dir = this.sessionDir(agent, project, part);
      await ensureDir(dir);
      const file = path.join(dir, "sessions.json");
      const current = (await exists(file)) ? await readJson(file, SessionsFileSchema) : {};
      const kept = current.runner === undefined || current.runner === runner ? current : {};
      await writeJson(file, { ...kept, [cli]: sessionId, runner });
    });
  }

  /**
   * Drops a conversation's session for a CLI, so its next turn starts a new one, when the record
   * still names `sessionId`; returns whether it did.
   */
  async dropSession(
    agent: Name,
    project: Name,
    cli: CliKind,
    sessionId: string,
    part?: string,
  ): Promise<boolean> {
    return this.mutex.run(async () => {
      const file = path.join(this.sessionDir(agent, project, part), "sessions.json");
      if (!(await exists(file))) {
        return false;
      }
      const current = await readJson(file, SessionsFileSchema);
      if (current[cli] !== sessionId) {
        return false;
      }
      const { [cli]: _dropped, ...kept } = current;
      await writeJson(file, kept);
      return true;
    });
  }

  /**
   * Records that a conversation's session for a CLI ended on `runner` and none is kept, as when a
   * reflection that began its own session completes: the record names the runner, so the
   * conversation's next turn is no first turn, and holds no session for the CLI. A record of
   * another runner goes, as `writeSession` replaces one, since sessions do not move between machines.
   */
  async endSession(
    agent: Name,
    project: Name,
    cli: CliKind,
    runner: Name,
    part?: string,
  ): Promise<void> {
    await this.mutex.run(async () => {
      const dir = this.sessionDir(agent, project, part);
      await ensureDir(dir);
      const file = path.join(dir, "sessions.json");
      const current = (await exists(file)) ? await readJson(file, SessionsFileSchema) : {};
      const { [cli]: _ended, ...kept } =
        current.runner === undefined || current.runner === runner ? current : {};
      await writeJson(file, { ...kept, runner });
    });
  }

  /** The last turn of one conversation: the scope's home, a channel's, a project's, or a thread's. */
  async readLastTurn(agent: Name, project: Name, part?: string): Promise<TurnRecord | null> {
    const file = path.join(this.sessionDir(agent, project, part), "last-turn.json");
    return (await exists(file)) ? readJson(file, TurnRecordSchema) : null;
  }

  /** The latest turn a citizen took in a scope, in any of its conversations there. */
  async readLatestTurn(agent: Name, project: Name): Promise<TurnRecord | null> {
    let latest = await this.readLastTurn(agent, project);
    const place = this.paths.agentProject(agent, project);
    const parts = [
      ...(await listDirs(path.join(place, "threads"))),
      ...(await listDirs(path.join(place, "channels"))).map((name) => `#${name}`),
      ...(await listDirs(path.join(place, "places"))).map((name) => `~${name}`),
    ];
    for (const part of parts) {
      const turn = await this.readLastTurn(agent, project, part);
      if (turn !== null && (latest === null || turnTime(turn) > turnTime(latest))) {
        latest = turn;
      }
    }
    return latest;
  }

  /** Records a turn's start so a crash leaves evidence for the next turn. */
  /** Records a turn's start and gives it the id its transcript will be filed under. */
  async beginTurn(record: TurnRecord): Promise<TurnRecord> {
    const parsed = TurnRecordSchema.parse({ ...record, id: record.id ?? this.newId() });
    await this.mutex.run(async () => {
      await this.writeTurnRecord(parsed);
      await this.events.append("turn.started", parsed.agent, {
        turnId: parsed.id,
        project: parsed.project,
        ...(parsed.thread === undefined ? {} : { thread: parsed.thread }),
        ...(parsed.channel === undefined ? {} : { channel: parsed.channel }),
        ...(parsed.place === undefined ? {} : { place: parsed.place }),
        trigger: parsed.trigger.kind,
        ...(parsed.trigger.heartbeat === undefined ? {} : { heartbeat: parsed.trigger.heartbeat }),
        session: parsed.session,
        runner: parsed.runner,
      });
    });
    return parsed;
  }

  /** Records a turn's end. Timeouts and errors become `turn.failed`; everything else `turn.completed`. */
  /** Records a turn's end, with the steps it took when the runner kept them. */
  async finishTurn(record: TurnRecord, transcript: readonly TranscriptEntry[] = []): Promise<void> {
    const parsed = TurnRecordSchema.parse(record);
    const failed = parsed.exitReason === "error" || parsed.exitReason === "timeout";
    await this.mutex.run(async () => {
      if (parsed.id !== undefined && transcript.length > 0) {
        await ensureDir(this.paths.agentTurns(parsed.agent));
        await writeFileAtomic(
          this.paths.agentTranscript(parsed.agent, parsed.id),
          `${transcript.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
        );
      }
      await this.writeTurnRecord(parsed);
      await this.refreshMember(parsed.agent);
      for (const id of parsed.crons ?? []) {
        await this.recordCronRun(id, parsed, failed);
      }
      // A turn shown a cron's failed fire sees it through by completing, as a turn whose prompt
      // was delivered and that the user did not stop.
      if (parsed.exitReason === "completed" || parsed.exitReason === "blocked") {
        for (const shown of parsed.cronFailures ?? []) {
          await this.catchUpCron(shown, parsed);
        }
      }
      if (parsed.exitReason === "stopped") {
        await this.events.append("turn.stopped", parsed.stoppedBy ?? USER_NAME, {
          ...(parsed.id === undefined ? {} : { turnId: parsed.id }),
          agent: parsed.agent,
          project: parsed.project,
          ...(parsed.thread === undefined ? {} : { thread: parsed.thread }),
          ...(parsed.channel === undefined ? {} : { channel: parsed.channel }),
          ...(parsed.place === undefined ? {} : { place: parsed.place }),
        });
      }
      await this.events.append(failed ? "turn.failed" : "turn.completed", parsed.agent, {
        ...(parsed.id === undefined ? {} : { turnId: parsed.id }),
        project: parsed.project,
        ...(parsed.thread === undefined ? {} : { thread: parsed.thread }),
        ...(parsed.channel === undefined ? {} : { channel: parsed.channel }),
        ...(parsed.place === undefined ? {} : { place: parsed.place }),
        trigger: parsed.trigger.kind,
        ...(parsed.trigger.heartbeat === undefined ? {} : { heartbeat: parsed.trigger.heartbeat }),
        session: parsed.session,
        cli: parsed.cli,
        exitReason: parsed.exitReason,
        costUsd: parsed.costUsd,
        ...(parsed.usage === null ? {} : { usage: parsed.usage }),
        ...(parsed.contextTokens === undefined ? {} : { contextTokens: parsed.contextTokens }),
        toolCalls: parsed.toolCalls,
        // What the transcript written above holds, so a count of idle turns needs no file read.
        ...(parsed.id !== undefined && transcript.length > 0
          ? { boardActions: boardActionsIn(transcript) }
          : {}),
        model: parsed.model,
        summary: parsed.status?.summary ?? null,
        needsUserDecision: parsed.status?.needsUserDecision ?? false,
        error: parsed.error,
        ...(parsed.resumeFailed === undefined ? {} : { resumeFailed: parsed.resumeFailed }),
        ...(parsed.transient === true ? { transient: true } : {}),
        ...(parsed.sessionDropped === true ? { sessionDropped: true } : {}),
      });
    });
  }

  async recordMerge(
    actor: Actor,
    input: { project: Name; taskId: Ulid; branch: string; ok: boolean; detail: string },
  ): Promise<void> {
    await this.mutex.run(async () => {
      await this.events.append(input.ok ? "merge.completed" : "merge.failed", actor.name, {
        project: input.project,
        taskId: input.taskId,
        branch: input.branch,
        detail: input.detail,
      });
    });
  }

  /**
   * Records how closing an abandoned `ghpr` task's pull request on GitHub went, once: the task's
   * link keeps it, so a restart does not try again.
   */
  async recordPullRequestClosed(
    actor: Actor,
    input: { taskId: Ulid; ok: boolean; detail: string },
  ): Promise<Task> {
    return this.mutex.run(async () => {
      const location = await this.findTask(input.taskId);
      const current = location.task;
      const pull = current.pullRequest;
      if (pull === undefined || pull.closed !== undefined) {
        return current;
      }
      const task = await this.writeTask(location.project, {
        ...current,
        pullRequest: {
          ...pull,
          closed: { at: this.now().toISOString(), ok: input.ok, detail: input.detail },
        },
      });
      await this.events.append(
        input.ok ? "pull_request.closed" : "pull_request.close_failed",
        actor.name,
        { project: location.project, taskId: task.id, url: pull.url, detail: input.detail },
      );
      return task;
    });
  }

  /**
   * Posts the board's word on a task's work into the task's thread, such as commits a runner
   * could not put on its branch: as the board, with every `@name` written as a plain name, so it
   * wakes nobody and counts toward no heartbeat. Null, posting nothing, once the thread is closed.
   */
  async postTaskNotice(taskId: Ulid, body: string): Promise<Message | null> {
    return this.mutex.run(async () => {
      const found = await this.tryFindThreadFile(taskId);
      if (found === null || found.thread.state !== "open") {
        return null;
      }
      return this.appendThreadMessage(SYSTEM_ACTOR.name, taskId, withoutMentions(body));
    });
  }

  /**
   * Records that a citizen's workspace in a conversation that has ended holds work on no branch, so
   * the scheduler gives the citizen a closing turn there to decide about it. False, recording
   * nothing, once `CLOSING_ATTEMPTS` closing turns have been given for it.
   */
  async recordLeftovers(input: {
    agent: Name;
    scope: Name;
    conversation: WorkspaceConversation;
  }): Promise<boolean> {
    const { conversation } = input;
    const payload = {
      agent: input.agent,
      project: input.scope,
      ...(conversation.kind === "thread"
        ? { thread: conversation.id }
        : conversation.kind === "channel"
          ? { channel: conversation.name }
          : { place: conversation.project }),
    };
    return this.mutex.run(async () => {
      // Each record gives one closing turn; a workspace whose closing turns kept failing is left.
      const earlier = (await this.events.readSince(null, Number.MAX_SAFE_INTEGER)).filter(
        (event) =>
          event.type === "workspace.leftovers" &&
          Object.entries(payload).every(([key, value]) => event.payload[key] === value),
      ).length;
      if (earlier >= CLOSING_ATTEMPTS) {
        return false;
      }
      await this.events.append("workspace.leftovers", SYSTEM_ACTOR.name, payload);
      return true;
    });
  }

  /**
   * Records a cron's fire, which the scheduler made; a one-time cron ends with it. Null, recording
   * nothing, for a cron ended or paused since the scheduler read it, which does not fire.
   */
  async cronFired(id: Ulid, at: string): Promise<Cron | null> {
    return this.mutex.run(async () => {
      const current = await this.readCron(id);
      if (current.ended !== undefined || current.paused !== undefined) {
        return null;
      }
      const cron = await this.writeCron({ ...current, lastFiredAt: at });
      await this.events.append("cron.fired", SYSTEM_ACTOR.name, this.cronPayload(cron));
      return isOneTime(cron.schedule)
        ? this.endCronUnlocked(cron, SYSTEM_ACTOR.name, "fired once, as set")
        : cron;
    });
  }

  /** Records a time a cron passed because the turn of its previous fire was still queued or running. */
  async cronSkipped(id: Ulid, at: string): Promise<Cron> {
    return this.mutex.run(async () => {
      const cron = await this.writeCron({ ...(await this.readCron(id)), lastSkippedAt: at });
      await this.events.append("cron.skipped", SYSTEM_ACTOR.name, this.cronPayload(cron));
      return cron;
    });
  }

  /**
   * How the turn a cron's fire started ended. A failure counts toward `cron_failing`, a completed
   * turn clears the count, and a stop, the user's decision, leaves it.
   */
  private async recordCronRun(id: Ulid, record: TurnRecord, failed: boolean): Promise<void> {
    if (record.id === undefined || !(await exists(this.paths.cron(id)))) {
      return;
    }
    const cron = await this.readCron(id);
    const outcome = record.exitReason === "stopped" ? "stopped" : failed ? "failed" : "completed";
    await this.writeCron({
      ...cron,
      lastRun: { turnId: record.id, at: record.endedAt ?? this.now().toISOString(), outcome },
      failures:
        outcome === "failed" ? cron.failures + 1 : outcome === "completed" ? 0 : cron.failures,
    });
  }

  /**
   * Marks a cron's failed fire caught up by a completed turn whose prompt named it, while that
   * failure is still its latest run. Its schedule and its run of failures stay as they are.
   */
  private async catchUpCron(
    shown: { cron: Ulid; turnId: Ulid },
    record: TurnRecord,
  ): Promise<void> {
    if (record.id === undefined || !(await exists(this.paths.cron(shown.cron)))) {
      return;
    }
    const cron = await this.readCron(shown.cron);
    const failure = cronFailure(cron);
    if (failure === null || failure.turnId !== shown.turnId) {
      return;
    }
    await this.writeCron({
      ...cron,
      lastRun: {
        ...failure,
        caughtUp: { turnId: record.id, at: record.endedAt ?? this.now().toISOString() },
      },
    });
  }

  /**
   * Whether a conversation with a workspace of its own has ended: a thread closed, a task ended
   * (for one from before tasks had threads), a channel archived, or a project archived, which ends
   * every citizen's conversation of its channels in the society scope.
   */
  async conversationEnded(conversation: WorkspaceConversation): Promise<boolean> {
    if (conversation.kind === "place") {
      return !(await this.projectLive(conversation.project));
    }
    if (conversation.kind === "channel") {
      const place = conversation.scope === SOCIETY_SCOPE ? null : conversation.scope;
      return !(await this.channelOpen(channelRef(place, conversation.name)));
    }
    const found = await this.tryFindThread(conversation.id);
    if (found !== null) {
      return found.thread.state === "closed";
    }
    try {
      const { task } = await this.findTask(conversation.id);
      return task.status === "done" || task.status === "abandoned";
    } catch {
      return false;
    }
  }

  /**
   * Records the outcome of a completing task's effect: done, or waiting again at its last stage so
   * its participants can reshape the plan. A landing's outcome, a merge's or a pull request's, is
   * posted to the task's thread, and a landed one announced in the task's channel.
   */
  async finishCompletion(
    actor: Actor,
    input: { taskId: Ulid; ok: boolean; detail: string },
  ): Promise<Task> {
    return this.mutex.run(async () => {
      const location = await this.findTask(input.taskId);
      const current = location.task;
      if (!current.completing) {
        throw new BoardError("INVALID_STATE", `task ${current.id} is not completing`);
      }
      const ts = this.now().toISOString();
      const landed = current.onDone !== "none";
      if (landed) {
        await this.postTaskNote(
          actor.name,
          current,
          input.ok
            ? asSentence(input.detail)
            : `Landing failed: ${asSentence(input.detail)} The task waits at its last stage for its participants to reshape the plan.`,
          input.ok
            ? { action: "landed", stage: current.stage, to: null }
            : { action: "reopened", stage: current.stage, to: current.stage },
        );
      }
      if (input.ok) {
        const task = await this.writeEndedTask(actor.name, location.project, {
          ...current,
          status: "done",
          completing: false,
          updatedAt: ts,
        });
        await this.events.append("task.completed", actor.name, {
          taskId: task.id,
          project: location.project,
          createdBy: task.createdBy,
          effect: task.onDone,
          detail: input.detail,
        });
        for (const name of new Set(task.stages.flatMap((stage) => stage.completedBy ?? []))) {
          await this.refreshMember(name);
        }
        if (landed) {
          await this.appendMessage(
            actor.name,
            channelRef(location.project, task.channel),
            `Task ${task.id} "${task.title}" is done: ${asSentence(input.detail)}`,
          );
        }
        return task;
      }
      const task = await this.writeTask(location.project, {
        ...current,
        status: "open",
        completing: false,
        stageSince: ts,
        updatedAt: ts,
        stages: current.stages.map((stage) =>
          stage.id === current.stage ? reopenStage(stage) : stage,
        ),
      });
      await this.events.append("task.reopened", actor.name, {
        taskId: task.id,
        project: location.project,
        stage: task.stage,
        detail: input.detail,
      });
      return task;
    });
  }

  /** Small named state files under data/state, for cursors the scheduler must keep across restarts. */
  async readState<T>(name: string, schema: z.ZodType<T>, fallback: T): Promise<T> {
    const file = path.join(this.paths.state(), `${name}.json`);
    return (await exists(file)) ? readJson(file, schema) : fallback;
  }

  async writeState(name: string, value: unknown): Promise<void> {
    await this.mutex.run(() => writeJson(path.join(this.paths.state(), `${name}.json`), value));
  }

  /** The project's dashboard, empty at revision 0 when it has none. */
  async readDashboard(slug: Name): Promise<Dashboard> {
    await this.readProject(slug);
    return this.dashboardOf(slug);
  }

  /**
   * Read loosely, since agents wrote dashboards by hand before they had a verb: a revision or an
   * author that does not parse counts as none.
   */
  private async dashboardOf(slug: Name): Promise<Dashboard> {
    const file = this.paths.dashboard(slug);
    if (!(await exists(file))) {
      return { project: slug, revision: 0, body: "" };
    }
    const { data, body } = await readLooseMarkdown(file);
    const revision = z.number().int().min(0).safeParse(data["revision"]);
    const updatedBy = NameSchema.safeParse(data["updatedBy"]);
    const updatedAt = IsoDateTimeSchema.safeParse(data["updatedAt"]);
    return {
      project: slug,
      revision: revision.success ? revision.data : 0,
      ...(updatedBy.success ? { updatedBy: updatedBy.data } : {}),
      ...(updatedAt.success ? { updatedAt: updatedAt.data } : {}),
      body,
    };
  }

  async listRunners(): Promise<Runner[]> {
    const runners: Runner[] = [];
    for (const file of await listFiles(this.paths.runners())) {
      runners.push((await readMarkdown(path.join(this.paths.runners(), file), RunnerSchema)).data);
    }
    return runners;
  }

  async readRunner(name: Name): Promise<Runner> {
    const file = this.paths.runner(name);
    if (!(await exists(file))) {
      throw new BoardError("NOT_FOUND", `runner ${name} not found`);
    }
    return (await readMarkdown(file, RunnerSchema)).data;
  }

  /**
   * Registers a runner and mints its token, returned once; only its hash is kept, outside the
   * projection. The runner reports its operating system, CLIs, and capabilities when it connects.
   * An enrolled runner names the machine that asked, which the event records.
   */
  async addRunner(
    actor: Actor,
    name: Name,
    enrolled?: { hostname: string },
  ): Promise<{ runner: Runner; token: string }> {
    if (actor.role !== USER_ROLE) {
      throw new BoardError("FORBIDDEN", "only the user adds runners");
    }
    const parsed = NameSchema.parse(name);
    return this.mutex.run(async () => {
      if (await exists(this.paths.runner(parsed))) {
        throw new BoardError("ALREADY_EXISTS", `runner ${parsed} already exists`);
      }
      const runner = RunnerSchema.parse({
        name: parsed,
        os: RunnerOsSchema.parse(
          process.platform === "win32"
            ? "windows"
            : process.platform === "darwin"
              ? "darwin"
              : "linux",
        ),
        clis: [],
        capabilities: [],
        status: "disconnected",
      });
      await writeMarkdown(this.paths.runner(parsed), runner, `# ${parsed}\n`);
      const token = mintToken();
      const tokens = await this.readRunnerTokens();
      await writeJson(this.runnerTokensFile(), {
        runners: { ...tokens, [parsed]: { tokenHash: hashToken(token) } },
      });
      this.runnerTokens.set(hashToken(token), parsed);
      await this.events.append("runner.added", actor.name, {
        name: parsed,
        ...(enrolled === undefined ? {} : { enrolledFrom: enrolled.hostname }),
      });
      return { runner, token };
    });
  }

  /** Maps a runner token to its runner's name, or null when unknown. */
  resolveRunnerToken(token: string): Name | null {
    return this.runnerTokens.get(hashToken(token)) ?? null;
  }

  private runnerTokensFile(): string {
    return path.join(this.paths.state(), "runners.json");
  }

  private async readRunnerTokens(): Promise<Record<Name, { tokenHash: string }>> {
    const file = this.runnerTokensFile();
    return (await exists(file)) ? (await readJson(file, RunnerTokensSchema)).runners : {};
  }

  private async loadRunnerTokens(): Promise<void> {
    this.runnerTokens.clear();
    for (const [name, { tokenHash }] of Object.entries(await this.readRunnerTokens())) {
      this.runnerTokens.set(tokenHash, name);
    }
  }

  /**
   * Renames a runner, which only the user does, and every record that names it: the projects
   * living on it, archived ones too, the citizens pinned to it, and every conversation's session
   * record, so sessions begun there go on resuming under the new name. Its token stays, and now
   * answers to `to`. Turn records and events keep the name they were written with. The hub
   * (`RunnerHub.renameRunner`) checks first that nothing runs there.
   *
   * The records go first and the runner's token and own record last, so a rename cut short, by a
   * crash or a failed write, finishes when run again. Until the token moves, `to` is still free;
   * once it has, its entry under `to` marks the rename as this one, so a record already written
   * under `to` is kept, being the one the token answers to, and the old one goes. Once the old
   * record is gone the rename is whole, though a crash right then leaves it unlogged.
   */
  async renameRunner(actor: Actor, from: Name, to: Name): Promise<RunnerRenamed> {
    this.assertUser(actor, "only the user may rename a runner");
    const parsed = NameSchema.safeParse(to);
    if (!parsed.success) {
      throw new BoardError(
        "VALIDATION",
        `${JSON.stringify(to)} is no runner name: a name is 1 to 32 lowercase letters, digits, or hyphens, starting with a letter or digit`,
      );
    }
    const name = parsed.data;
    return this.mutex.run(async () => {
      const current = await this.readRunner(from);
      if (name === from) {
        throw new BoardError("INVALID_STATE", `runner ${from} is already named ${name}`);
      }
      const tokens = await this.readRunnerTokens();
      const finishing = tokens[from] === undefined && tokens[name] !== undefined;
      const written = await exists(this.paths.runner(name));
      if (written && !finishing) {
        throw new BoardError("ALREADY_EXISTS", `runner ${name} already exists`);
      }
      const projects: Name[] = [];
      for (const slug of await listDirs(this.paths.projects())) {
        if ((await this.readProject(slug)).runner === from) {
          await this.updateProject(slug, (project) => ({ ...project, runner: name }));
          projects.push(slug);
        }
      }
      const agents: Name[] = [];
      for (const agent of await this.listAgents()) {
        if (agent.homeRunner === from) {
          await this.updateAgent(agent.name, (each) => ({ ...each, homeRunner: name }));
          await this.refreshMember(agent.name);
          agents.push(agent.name);
        }
      }
      // A citizen may have a record for each of hundreds of threads, read under the mutex, so
      // they are read and written a batch at a time.
      let sessions = 0;
      const files = await this.sessionFiles();
      for (let at = 0; at < files.length; at += SESSION_BATCH) {
        const renamed = await Promise.all(
          files.slice(at, at + SESSION_BATCH).map(async (file) => {
            const record = await readJson(file, SessionsFileSchema);
            if (record.runner !== from) {
              return false;
            }
            await writeJson(file, { ...record, runner: name });
            return true;
          }),
        );
        sessions += renamed.filter((each) => each).length;
      }
      const { [from]: moving, ...others } = tokens;
      if (moving !== undefined) {
        await writeJson(this.runnerTokensFile(), { runners: { ...others, [name]: moving } });
      }
      const token = moving ?? tokens[name];
      let runner: Runner;
      if (written) {
        runner = await this.readRunner(name);
      } else {
        const doc = await readMarkdown(this.paths.runner(from), RunnerSchema);
        runner = RunnerSchema.parse({ ...current, name });
        const heading = `# ${from}\n`;
        await writeMarkdown(
          this.paths.runner(name),
          runner,
          doc.body.startsWith(heading) ? `# ${name}\n${doc.body.slice(heading.length)}` : doc.body,
        );
      }
      await rm(this.paths.runner(from), { force: true });
      await this.events.append("runner.renamed", actor.name, {
        from,
        to: name,
        projects,
        agents,
        sessions,
      });
      // Last, with no wait after it: the runner's next request, a registration included, names it
      // `to` only once the caller holds the rename, so the hub re-keys before any arrives.
      if (token !== undefined) {
        this.runnerTokens.set(token.tokenHash, name);
      }
      return { runner, projects, agents, sessions };
    });
  }

  /**
   * Removes a runner, which only the user does, with what names it: `runner` on the archived
   * projects that lived on it, the pins of the citizens pinned to it, so each is pinned again on its
   * next turn outside a project, and the CLIs' session ids in every conversation's session record
   * begun there, so a runner later given the name never tries to resume them, while the record
   * keeps naming the runner, so the conversation's next turn elsewhere starts afresh as one after a
   * move does, not as a first turn. Its token stops answering. A project that still
   * lives there refuses the removal, since its repository is there: the user moves it first. Turn
   * records and events keep the name. The hub (`RunnerHub.removeRunner`) checks first that nothing
   * runs there and that the runner is paused or away.
   *
   * The records go first, then the token, and the runner's own record last, so a removal cut short,
   * by a crash or a failed write, finishes when run again: the runner counts as known while its
   * record or its token's entry is left. Once both are gone the removal is whole, though a crash
   * right then leaves it unlogged.
   */
  async removeRunner(actor: Actor, name: Name): Promise<RunnerRemoved> {
    this.assertUser(actor, "only the user may remove a runner");
    const parsed = NameSchema.parse(name);
    return this.mutex.run(async () => {
      const tokens = await this.readRunnerTokens();
      if (!(await exists(this.paths.runner(parsed))) && tokens[parsed] === undefined) {
        throw new BoardError("NOT_FOUND", `runner ${parsed} not found`);
      }
      const living: Name[] = [];
      const projects: Name[] = [];
      for (const slug of await listDirs(this.paths.projects())) {
        const project = await this.readProject(slug);
        if (project.runner === parsed) {
          (project.archived === undefined ? living : projects).push(slug);
        }
      }
      if (living.length > 0) {
        const one = living.length === 1;
        throw new BoardError(
          "INVALID_STATE",
          `runner ${parsed} cannot be removed while ${living.join(", ")} ${one ? "lives" : "live"} there; move ${one ? "it" : "them"} to another runner first`,
        );
      }
      for (const slug of projects) {
        await this.updateProject(slug, ({ runner: _removed, ...rest }) => rest);
      }
      const agents: Name[] = [];
      for (const agent of await this.listAgents()) {
        if (agent.homeRunner === parsed) {
          await this.updateAgent(agent.name, ({ homeRunner: _removed, ...rest }) => rest);
          await this.refreshMember(agent.name);
          agents.push(agent.name);
        }
      }
      const sessions = await this.clearSessionIds(
        await this.sessionFiles(),
        (record) => record.runner === parsed,
      );
      const { [parsed]: removed, ...others } = tokens;
      if (removed !== undefined) {
        await writeJson(this.runnerTokensFile(), { runners: others });
      }
      for (const [hash, owner] of this.runnerTokens) {
        if (owner === parsed) {
          this.runnerTokens.delete(hash);
        }
      }
      await rm(this.paths.runner(parsed), { force: true });
      await this.events.append("runner.removed", actor.name, {
        name: parsed,
        projects,
        agents,
        sessions,
      });
      return { name: parsed, projects, agents, sessions };
    });
  }

  /**
   * Drops the session ids of the records `which` picks, keeping the rest of each, as when a session
   * ends, read and written a batch at a time, as a rename does; returns how many held one. A record
   * that kept none, as a removal cut short leaves, counts no more.
   */
  private async clearSessionIds(
    files: readonly string[],
    which: (record: SessionsFile) => boolean,
  ): Promise<number> {
    let cleared = 0;
    for (let at = 0; at < files.length; at += SESSION_BATCH) {
      const batch = await Promise.all(
        files.slice(at, at + SESSION_BATCH).map(async (file) => {
          const record = await readJson(file, SessionsFileSchema);
          if (!which(record) || CliKindSchema.options.every((cli) => record[cli] === undefined)) {
            return false;
          }
          const kept = { ...record };
          for (const cli of CliKindSchema.options) {
            delete kept[cli];
          }
          await writeJson(file, kept);
          return true;
        }),
      );
      cleared += batch.filter((each) => each).length;
    }
    return cleared;
  }

  /**
   * Every conversation's session record, each citizen's scopes and the threads, channels, and
   * places beside them, or one citizen's alone.
   */
  private async sessionFiles(only?: Name): Promise<string[]> {
    const dirs: string[] = [];
    for (const agent of only === undefined ? await listDirs(this.paths.agents()) : [only]) {
      for (const scope of await listDirs(this.paths.agentProjects(agent))) {
        const dir = this.paths.agentProject(agent, scope);
        dirs.push(dir);
        for (const kind of ["threads", "channels", "places"]) {
          for (const part of await listDirs(path.join(dir, kind))) {
            dirs.push(path.join(dir, kind, part));
          }
        }
      }
    }
    const files: string[] = [];
    for (let at = 0; at < dirs.length; at += SESSION_BATCH) {
      const batch = dirs
        .slice(at, at + SESSION_BATCH)
        .map((dir) => path.join(dir, "sessions.json"));
      const found = await Promise.all(batch.map((file) => exists(file)));
      files.push(...batch.filter((_, index) => found[index] === true));
    }
    return files;
  }

  /**
   * Places a project on the runner that will hold its repository, unless it already lives on one,
   * and returns where it lives. Placement is once: every later turn of the project goes there,
   * until the user moves the project (`recordProjectMove`).
   */
  async placeProject(slug: Name, runner: Name): Promise<Name> {
    return this.mutex.run(async () => {
      const project = await this.readProject(slug);
      if (project.runner !== undefined) {
        return project.runner;
      }
      await this.readRunner(runner);
      await this.updateProject(slug, (current) => ({ ...current, runner }));
      await this.events.append("project.placed", SYSTEM_ACTOR.name, { slug, runner });
      return runner;
    });
  }

  /**
   * An agent's home as a repository runners clone and push to, made one if it was not yet, and
   * the directory it lives in, which the git endpoint serves.
   */
  async ensureHomeRepo(agent: Name): Promise<string> {
    const record = await this.readAgent(agent);
    if (record.cli === null) {
      throw new BoardError("INVALID_STATE", `${agent} takes no turns, so its home is not shared`);
    }
    const home = this.paths.agent(agent);
    await this.mutex.run(() => this.homes.ensure(home));
    return home;
  }

  /**
   * Conflict copies in an agent's home: files a runner kept beside the board's version when two of
   * the agent's turns changed them at once, until the agent merges and deletes them, by path, each
   * with when it reached the board.
   */
  async listHomeConflicts(agent: Name): Promise<HomeConflict[]> {
    const home = this.paths.agent(agent);
    const found: HomeConflict[] = [];
    const walk = async (dir: string, prefix: string): Promise<void> => {
      for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
        if (prefix === "" && SKIPPED_IN_HOME.has(entry.name)) {
          continue;
        }
        const relative = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
        if (entry.isDirectory()) {
          await walk(path.join(dir, entry.name), relative);
          continue;
        }
        const file = entry.isFile() ? conflictCopyOf(relative) : null;
        if (file !== null) {
          // A push that reconciled the copy may have removed it since the walk read the directory.
          const since =
            (await this.homes.changedAt(home, relative)) ??
            (await stat(path.join(home, relative)).catch(() => null))?.mtime.toISOString();
          if (since !== undefined) {
            found.push({ path: relative, file, since });
          }
        }
      }
    };
    await walk(home, "");
    return found.toSorted((a, b) => a.path.localeCompare(b.path));
  }

  /** The newest `limit` changes to an agent's home, newest first; empty while it is no repository. */
  async homeHistory(agent: Name, limit: number): Promise<HomeHistory> {
    await this.readAgent(agent);
    return this.homes.history(this.paths.agent(agent), limit);
  }

  /** One change to an agent's home, file by file with its patch. */
  async homeChange(agent: Name, commit: string): Promise<HomeFileDiff[]> {
    await this.readAgent(agent);
    const id = CommitIdSchema.safeParse(commit);
    const files = id.success ? await this.homes.change(this.paths.agent(agent), id.data) : null;
    if (files === null) {
      throw new BoardError("NOT_FOUND", `${agent}'s home has no commit ${commit}`);
    }
    return files;
  }

  /**
   * Pins an agent's work outside any project to a runner, unless it is pinned already, and returns
   * where it is pinned. With `from`, it moves the pin only while it still names `from`, so two
   * turns that both find a runner without the agent's CLI move it once.
   */
  async pinAgent(name: Name, runner: Name, from?: Name): Promise<Name> {
    return this.mutex.run(async () => {
      const current = await this.readAgent(name);
      if (current.homeRunner !== undefined && current.homeRunner !== from) {
        return current.homeRunner;
      }
      await this.readRunner(runner);
      await this.updateAgent(name, (agent) => ({ ...agent, homeRunner: runner }));
      await this.refreshMember(name);
      await this.events.append("agent.placed", SYSTEM_ACTOR.name, {
        agent: name,
        runner,
        ...(from === undefined ? {} : { from }),
      });
      return runner;
    });
  }

  /**
   * Sets the runner an agent's work outside any project runs on, or clears it so the next such
   * turn pins it again. The user's choice: its conversations there start afresh on the new runner,
   * while its memory and skills follow it in its home.
   */
  async setAgentRunner(actor: Actor, name: Name, runner: Name | null): Promise<Agent> {
    this.assertUser(actor, "only the user may move a citizen to another runner");
    const chosen = runner === null ? null : NameSchema.parse(runner);
    return this.mutex.run(async () => {
      const current = await this.readAgent(name);
      if (current.status !== "active" || current.cli === null) {
        throw new BoardError("INVALID_STATE", `${name} takes no turns, so it runs nowhere`);
      }
      if (chosen !== null) {
        await this.readRunner(chosen);
      }
      const { homeRunner: previous, ...rest } = current;
      const next = await this.updateAgent(name, () =>
        chosen === null ? rest : { ...rest, homeRunner: chosen },
      );
      await this.refreshMember(name);
      await this.events.append("agent.configured", actor.name, {
        agent: name,
        homeRunner: chosen,
        previous: previous ?? null,
      });
      return next;
    });
  }

  /**
   * The board's half of moving a project to another runner, which only the user does, checked
   * before anything travels and while the hub holds the project's turns: the project is active and
   * lives on a runner other than `to`, which the board knows; no task there is landing, since its
   * landing runs on the old runner; and no turn runs in the project. Tasks in play move with their
   * branches, so the answer lists them for the capabilities the new runner must offer.
   */
  async prepareProjectMove(
    actor: Actor,
    slug: Name,
    to: Name,
  ): Promise<{ project: Project & { runner: Name }; inPlay: Task[] }> {
    this.assertUser(actor, "only the user may move a project to another runner");
    const runner = NameSchema.parse(to);
    return this.mutex.run(async () => {
      const project = await this.readActiveProject(slug);
      const from = project.runner;
      if (from === undefined) {
        throw new BoardError(
          "INVALID_STATE",
          `project ${slug} lives on no runner yet; its first turn places it`,
        );
      }
      if (from === runner) {
        throw new BoardError("INVALID_STATE", `project ${slug} already lives on ${runner}`);
      }
      await this.readRunner(runner);
      const inPlay = (await this.listTasks(slug)).filter(
        (task) => task.status === "open" || task.status === "claimed",
      );
      const landing = inPlay.filter((task) => task.completing);
      if (landing.length > 0) {
        throw new BoardError(
          "INVALID_STATE",
          `project ${slug} cannot be moved while ${landing.length} task(s) land on ${from} (${landing.map((task) => task.id).join(", ")}); move it once they have landed`,
        );
      }
      await this.assertProjectQuiet(actor, slug, `project ${slug} cannot be moved`);
      return { project: { ...project, runner: from }, inPlay };
    });
  }

  /**
   * Records that a project moved, once its new runner holds every branch its old one had, or with
   * nothing carried when the user moved it while the old runner was away: every later turn of
   * the project goes to `to`. Refused when the project was archived or moved meanwhile.
   */
  async recordProjectMove(
    actor: Actor,
    move: { slug: Name; from: Name; to: Name; carried: number | null },
  ): Promise<Project> {
    this.assertUser(actor, "only the user may move a project to another runner");
    return this.mutex.run(async () => {
      const current = await this.readActiveProject(move.slug);
      if (current.runner !== move.from) {
        throw new BoardError(
          "INVALID_STATE",
          `project ${move.slug} no longer lives on ${move.from}, so this move no longer applies`,
        );
      }
      await this.readRunner(move.to);
      const project = await this.updateProject(move.slug, (each) => ({ ...each, runner: move.to }));
      await this.events.append("project.moved", actor.name, {
        slug: move.slug,
        from: move.from,
        to: move.to,
        carried: move.carried,
      });
      return project;
    });
  }

  /**
   * Makes the repository a move carries a project through, for the server's git route to serve,
   * and answers the move's id, which names it; `dropMoveRepo` removes it when the move ends.
   */
  async openMoveRepo(): Promise<Ulid> {
    const id = this.newId();
    await this.moves.open(this.paths.move(id));
    return id;
  }

  async dropMoveRepo(id: Ulid): Promise<void> {
    await this.moves.drop(this.paths.move(UlidSchema.parse(id)));
  }

  /** Where the moves' repositories live, which the server's git route serves from. */
  get moveRepos(): string {
    return this.paths.moves();
  }

  /** The projection a runner mirrors for its agents to read, by relative path, with hashes. */
  async boardManifest(): Promise<Record<string, string>> {
    return this.files.manifest(this.paths.board, () => true);
  }

  async readBoardFiles(paths: readonly string[]): Promise<Record<string, string>> {
    return this.files.read(this.paths.board, paths, () => true);
  }

  /**
   * The whole projection, for a runner's first copy: its totals, then each file whose path sorts
   * after `after`, in order, read as it is reached (`FileTree.stream`).
   */
  boardStream(after: string | null): AsyncGenerator<BoardStreamStart | StreamedFile> {
    return this.files.stream(this.paths.board, after, () => true);
  }

  private async writeTurnRecord(record: TurnRecord): Promise<void> {
    const dir = this.sessionDir(record.agent, record.project, conversationPart(record));
    await ensureDir(dir);
    await writeJson(path.join(dir, "last-turn.json"), record);
  }

  // ---------------------------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------------------------

  private async initialize(input: InitInput): Promise<string> {
    const createdAt = this.now().toISOString();
    const society: Society = SocietySchema.parse({
      name: input.name,
      version: 1,
      createdAt,
      channels: [...SOCIETY_CHANNELS],
    });
    for (const dir of [
      this.paths.roles(),
      this.paths.proposals(),
      this.paths.decisions(),
      this.paths.runners(),
      this.paths.members(),
      this.paths.societyKnowledge(),
      this.paths.societySkills(),
      this.paths.projects(),
      this.paths.agents(),
      this.paths.events(),
      this.paths.state(),
    ]) {
      await ensureDir(dir);
    }
    for (const channel of society.channels) {
      await ensureDir(this.paths.societyChannel(channel));
    }
    await writeMarkdown(this.paths.societyFile(), society, `# ${society.name}\n`);
    for (const charter of SEED_ROLES) {
      await writeMarkdown(
        this.paths.role(charter.name),
        charter,
        `# ${charter.name}\n\n${charter.purpose}\n`,
      );
      this.roleCache.set(charter.name, charter);
    }
    await writeJson(this.paths.pausedFile(), { paused: false });

    const userToken = mintToken();
    const userCharter = await this.readRole(USER_ROLE);
    const user: Agent = AgentSchema.parse({
      name: USER_NAME,
      role: USER_ROLE,
      cli: null,
      memberships: [],
      subscriptions: [],
      status: "active",
      createdAt,
      tokenHash: hashToken(userToken),
    });
    await this.writeAgentHome(user, userCharter);
    await this.events.append("society.initialized", USER_NAME, { name: society.name });
    return userToken;
  }

  /** The charter as the citizen reads it: its purpose, the routing rule for lessons, and its own seed instructions. */
  private async writeAgentRole(agent: Name, charter: RoleCharter, seed: string): Promise<void> {
    await writeMarkdown(
      this.paths.agentRole(agent),
      { role: charter.name, agent },
      `# ${agent}, ${charter.name}\n\n${charter.purpose}\n\n` +
        `Route every lesson with one question: about me, my craft, or the user, it goes in memory/core.md; ` +
        `about how this codebase behaves, it goes in the repo's AGENTS.md or README; ` +
        `about this project as a place (runners, access, flow, where results live), it goes in the project's knowledge; ` +
        `something everyone should know, post it.\n` +
        (seed.length === 0 ? "" : `\n${SEED_INSTRUCTIONS_HEADING}\n\n${seed}\n`),
    );
  }

  /**
   * A charter change reaches every active member of the role: each one's role file is rewritten
   * from the new charter, keeping the seed instructions that are the member's own.
   */
  private async refreshAgentRoles(charter: RoleCharter): Promise<void> {
    for (const agent of await this.listAgents()) {
      if (agent.role !== charter.name || agent.status !== "active") {
        continue;
      }
      const file = this.paths.agentRole(agent.name);
      const body = (await exists(file))
        ? (await readMarkdown(file, z.record(z.string(), z.unknown()))).body
        : "";
      const at = body.indexOf(`\n${SEED_INSTRUCTIONS_HEADING}\n`);
      const seed = at < 0 ? "" : body.slice(at + SEED_INSTRUCTIONS_HEADING.length + 2).trim();
      await this.writeAgentRole(agent.name, charter, seed);
    }
  }

  private async writeAgentHome(
    agent: Agent,
    charter: RoleCharter,
    seedInstructions?: string,
  ): Promise<void> {
    await writeJson(this.paths.agentFile(agent.name), agent);
    this.noteAgent(agent);
    await this.writeAgentRole(agent.name, charter, seedInstructions?.trim() ?? "");
    await ensureDir(this.paths.agentMemory(agent.name));
    if (!(await exists(this.paths.agentMemoryCore(agent.name)))) {
      await writeMarkdown(
        this.paths.agentMemoryCore(agent.name),
        { agent: agent.name, updatedAt: agent.createdAt },
        MEMORY_CORE_TEMPLATE,
      );
    }
    if (!(await exists(this.paths.agentProfile(agent.name)))) {
      await writeMarkdown(
        this.paths.agentProfile(agent.name),
        { agent: agent.name, updatedAt: agent.createdAt },
        PROFILE_TEMPLATE,
      );
    }
    await ensureDir(this.paths.agentSkills(agent.name));
    for (const slug of agent.memberships) {
      await this.ensureAgentProject(agent.name, slug);
    }
    // A home is a repository from its first commit, which holds the files written above.
    if (agent.cli !== null) {
      await this.homes.ensure(this.paths.agent(agent.name));
    }
    this.tokenIndex.set(agent.tokenHash, { name: agent.name, role: agent.role });
    await this.refreshMember(agent.name);
  }

  /**
   * The directory a scope's session records live in. The working notes beside them are the
   * citizen's to create: the board writes no tracked file in a home after creating it, or the
   * home's working tree would no longer take pushes.
   */
  private async ensureAgentProject(name: Name, slug: Name): Promise<void> {
    const dir = this.paths.agentProject(name, slug);
    await ensureDir(dir);
    if (!(await exists(path.join(dir, "sessions.json")))) {
      await writeJson(path.join(dir, "sessions.json"), {});
    }
  }

  /**
   * Rewrites a citizen's roster entry from its record, its claims, its task history, its last
   * turn, and its profile. Every path that changes one of those must call it.
   */
  private async refreshMember(name: Name): Promise<void> {
    if (!(await exists(this.paths.agentFile(name)))) {
      return;
    }
    const agent = await this.readAgent(name);
    const charter = await this.readRole(agent.role);
    let claimsHeld = 0;
    let tasksDone = 0;
    for (const project of await listDirs(this.paths.projects())) {
      for (const task of await this.listTasks(project)) {
        if (task.status === "claimed" && task.claimedBy === name) {
          claimsHeld += 1;
        } else if (
          task.status === "done" &&
          task.stages.some((stage) => stage.completedBy === name)
        ) {
          tasksDone += 1;
        }
      }
    }
    let lastTurnAt: string | undefined;
    let lastTurnOutcome: string | undefined;
    let lastModel: string | undefined;
    for (const scope of await listDirs(this.paths.agentProjects(name))) {
      const turn = await this.readLatestTurn(name, scope);
      const at = turn?.endedAt ?? turn?.startedAt;
      if (turn !== null && at !== undefined && (lastTurnAt === undefined || at > lastTurnAt)) {
        lastTurnAt = at;
        lastTurnOutcome = `${turn.trigger.kind} on ${scope}${turnConversation(turn)}: ${turn.exitReason ?? "running"}${
          turn.status === null ? "" : `, ${turn.status.summary.slice(0, 160)}`
        }`;
        // A model another CLI reported, before a switch, is not the citizen's CLI's.
        lastModel = turn.cli === agent.cli ? (turn.model ?? undefined) : undefined;
      }
    }
    const member = MemberSchema.parse({
      name: agent.name,
      role: agent.role,
      cli: agent.cli,
      ...(agent.homeRunner === undefined ? {} : { homeRunner: agent.homeRunner }),
      status: agent.status,
      resident: charter.resident,
      ...(agent.model === undefined ? {} : { model: agent.model }),
      ...(lastModel === undefined ? {} : { lastModel }),
      ...(agent.effort === undefined ? {} : { effort: agent.effort }),
      skills: (await this.listAgentSkills(name)).map((skill) => skill.name),
      memberships: agent.memberships,
      subscriptions: agent.subscriptions,
      claimsHeld,
      tasksDone,
      ...(lastTurnAt === undefined ? {} : { lastTurnAt }),
      ...(lastTurnOutcome === undefined ? {} : { lastTurnOutcome }),
      createdAt: agent.createdAt,
      ...(agent.retiredAt === undefined ? {} : { retiredAt: agent.retiredAt }),
    });
    await writeMarkdown(this.paths.member(name), member, await this.readProfile(name));
  }

  private assertMayReallocate(actor: Actor, target: Name): void {
    if (target !== actor.name && !REALLOCATING_ROLES.includes(actor.role)) {
      throw new BoardError(
        "FORBIDDEN",
        "only the user, the steward, or the concierge may move another citizen",
      );
    }
  }

  private async loadTokenIndex(): Promise<void> {
    this.tokenIndex.clear();
    for (const agent of await this.listAgents()) {
      if (agent.status === "active") {
        this.tokenIndex.set(agent.tokenHash, { name: agent.name, role: agent.role });
      }
    }
  }

  /**
   * Sets the model a citizen's turns run with, or clears it for the CLI's default. It applies from
   * the citizen's next turn; the runner starts a warm session afresh when the model changes.
   */
  async setAgentModel(actor: Actor, name: Name, model: string | null): Promise<Agent> {
    this.assertUser(actor, "only the user may change a citizen's model");
    const chosen = model === null ? null : ModelNameSchema.parse(model);
    return this.mutex.run(async () => {
      const current = await this.readAgent(name);
      if (current.status !== "active" || current.cli === null) {
        throw new BoardError("INVALID_STATE", `${name} takes no turns, so it has no model to set`);
      }
      const { model: previous, ...rest } = current;
      const next = await this.updateAgent(name, () =>
        chosen === null ? rest : { ...rest, model: chosen },
      );
      await this.refreshMember(name);
      await this.events.append("agent.configured", actor.name, {
        agent: name,
        model: chosen,
        previous: previous ?? null,
      });
      return next;
    });
  }

  /**
   * Sets the reasoning effort a citizen's turns run with, or clears it for the model's own default.
   * It applies from the citizen's next turn; the runner starts a warm session afresh when it changes.
   */
  async setAgentEffort(actor: Actor, name: Name, effort: string | null): Promise<Agent> {
    this.assertUser(actor, "only the user may change a citizen's reasoning effort");
    const chosen = effort === null ? null : EffortSchema.parse(effort);
    return this.mutex.run(async () => {
      const current = await this.readAgent(name);
      if (current.status !== "active" || current.cli === null) {
        throw new BoardError("INVALID_STATE", `${name} takes no turns, so it has no effort to set`);
      }
      const { effort: previous, ...rest } = current;
      const next = await this.updateAgent(name, () =>
        chosen === null ? rest : { ...rest, effort: chosen },
      );
      await this.refreshMember(name);
      await this.events.append("agent.configured", actor.name, {
        agent: name,
        effort: chosen,
        previous: previous ?? null,
      });
      return next;
    });
  }

  /**
   * Switches the CLI a citizen's turns run on, with the model and the effort it runs with there,
   * each left unset for the new CLI's default when not given, since the old ones belong to the old
   * CLI. It applies from the citizen's next turn: a turn in flight ends on the old CLI, and the
   * stages it holds keep their leases. It is refused unless every runner its turns must run on
   * offers the new CLI (`cliRefusal`). Every session id its conversations keep goes, of every CLI
   * kind, with the runner each began on kept, so the next turn in each starts a session on the new
   * CLI and none resumes one from before the switch, as a switch back would find of the CLI's
   * earlier ones.
   */
  async setAgentCli(
    actor: Actor,
    name: Name,
    input: { cli: CliKind; model?: string | null | undefined; effort?: string | null | undefined },
  ): Promise<Agent> {
    this.assertUser(actor, "only the user may switch a citizen's CLI");
    const cli = CliKindSchema.parse(input.cli);
    const model = input.model ?? null;
    const effort = input.effort ?? null;
    const chosenModel = model === null ? null : ModelNameSchema.parse(model);
    const chosenEffort = effort === null ? null : EffortSchema.parse(effort);
    return this.mutex.run(async () => {
      const current = await this.readAgent(name);
      if (current.status !== "active" || current.cli === null) {
        throw new BoardError("INVALID_STATE", `${name} takes no turns, so it has no CLI to switch`);
      }
      if (current.cli === cli) {
        throw new BoardError("INVALID_STATE", `${name} runs on ${cli} already`);
      }
      const refusal = await this.cliRefusal(current, cli);
      if (refusal !== null) {
        throw new BoardError("INVALID_STATE", `${name} cannot switch to ${cli}: ${refusal}`);
      }
      // The sessions go first, so a switch a failed write cut short leaves the CLI as it was, and
      // the switch can be made again; one cut short after it starts its sessions afresh, no more.
      const sessions = await this.clearSessionIds(await this.sessionFiles(name), () => true);
      const { model: previousModel, effort: previousEffort, ...rest } = current;
      const next = await this.updateAgent(name, () => ({
        ...rest,
        cli,
        ...(chosenModel === null ? {} : { model: chosenModel }),
        ...(chosenEffort === null ? {} : { effort: chosenEffort }),
      }));
      await this.refreshMember(name);
      await this.events.append("agent.configured", actor.name, {
        agent: name,
        cli,
        model: chosenModel,
        effort: chosenEffort,
        previous: {
          cli: current.cli,
          model: previousModel ?? null,
          effort: previousEffort ?? null,
        },
        sessions,
      });
      return next;
    });
  }

  /**
   * Why a citizen's turns could not all run on `cli`, or null when they can: each runner they must
   * run on offers it, as the runner last reported when it connected. Those are its pinned runner,
   * and the runner each project it belongs to lives on; a project on none yet goes where the CLI is
   * at its first turn. With no pin, its work outside projects goes to any runner with the CLI, so
   * some runner must offer it.
   */
  private async cliRefusal(agent: Agent, cli: CliKind): Promise<string | null> {
    const runners = new Map((await this.listRunners()).map((runner) => [runner.name, runner.clis]));
    const offered = (runner: Name): string => {
      const clis = runners.get(runner) ?? [];
      return clis.length === 0 ? "has reported no CLI" : `offers only ${clis.join(" and ")}`;
    };
    const reasons: string[] = [];
    if (agent.homeRunner !== undefined && !(runners.get(agent.homeRunner) ?? []).includes(cli)) {
      reasons.push(
        `its work outside projects runs on runner ${agent.homeRunner}, which ${offered(agent.homeRunner)}`,
      );
    }
    const living = new Map<Name, Name[]>();
    for (const slug of agent.memberships) {
      const project = await this.readProject(slug).catch(() => null);
      const runner = project?.archived === undefined ? project?.runner : undefined;
      if (runner !== undefined && !(runners.get(runner) ?? []).includes(cli)) {
        living.set(runner, [...(living.get(runner) ?? []), slug]);
      }
    }
    for (const [runner, slugs] of living) {
      reasons.push(
        `${slugs.join(", ")} ${slugs.length === 1 ? "lives" : "live"} on runner ${runner}, which ${offered(runner)}`,
      );
    }
    if (
      agent.homeRunner === undefined &&
      ![...runners.values()].some((clis) => clis.includes(cli))
    ) {
      reasons.push("no runner offers it");
    }
    return reasons.length === 0 ? null : reasons.join("; ");
  }

  private async updateAgent(name: Name, mutate: (agent: Agent) => Agent): Promise<Agent> {
    const current = await this.readAgent(name);
    const next = AgentSchema.parse(mutate(current));
    await writeJson(this.paths.agentFile(name), next);
    this.noteAgent(next);
    return next;
  }

  /**
   * Keeps the wake latency's roster as the record just written has it, as the Metrics view reads
   * citizens: those that take turns.
   */
  private noteAgent(agent: Agent): void {
    if (this.mentionRoster !== null && agent.cli !== null) {
      this.mentionRoster.set(agent.name, { name: agent.name, memberships: agent.memberships });
    }
  }

  private async updateProject(slug: Name, mutate: (project: Project) => Project): Promise<Project> {
    const doc = await readMarkdown(this.paths.projectFile(slug), ProjectSchema);
    const next = ProjectSchema.parse(mutate(doc.data));
    await writeMarkdown(this.paths.projectFile(slug), next, doc.body);
    return next;
  }

  private assertAdmin(actor: Actor): void {
    if (actor.role !== USER_ROLE && actor.role !== "steward") {
      throw new BoardError("FORBIDDEN", "only the user or the steward may administer the society");
    }
  }

  private assertUser(actor: Actor, message: string): void {
    if (actor.role !== USER_ROLE) {
      throw new BoardError("FORBIDDEN", message);
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Provisioning: what an approval executes. Validation never writes; execution assumes it passed.
  // ---------------------------------------------------------------------------------------------

  private async validateProvision(
    kind: ProposalKind,
    charter: Record<string, unknown>,
  ): Promise<void> {
    switch (kind) {
      case "member":
        await this.validateAddAgent(memberToAgentInput(MemberProposalSchema.parse(charter)));
        return;
      case "channel":
        await this.validateAddChannel(ChannelProposalSchema.parse(charter));
        return;
      case "role":
        await this.validateRole(RoleCharterSchema.parse(charter));
        return;
      case "retirement":
        await this.validateRetire(RetirementProposalSchema.parse(charter).agent);
        return;
      case "skill":
        SkillProposalSchema.parse(charter);
        return;
      case "archive":
        await this.validateArchive(ArchiveProposalSchema.parse(charter).project);
        return;
      case "reallocation":
        await this.reallocatedRole(ReallocationProposalSchema.parse(charter));
        return;
      default:
        return;
    }
  }

  /**
   * The role as a reallocation would leave it, with what changes: refused for the user's charter,
   * a role that does not exist, a charter the changes would make invalid, and changes the role
   * has already.
   */
  private async reallocatedRole(
    reallocation: ReallocationProposal,
  ): Promise<{ next: RoleCharter; changed: string[] }> {
    if (reallocation.role === USER_ROLE) {
      throw new BoardError("FORBIDDEN", "the user charter is not subject to proposals");
    }
    const current = await this.readRole(reallocation.role);
    const next = RoleCharterSchema.parse(applyRoleChanges(current, reallocation.changes));
    await this.validateRole(next);
    const changed = roleChangeLines(current, reallocation.changes);
    if (changed.length === 0) {
      throw new BoardError(
        "VALIDATION",
        `role ${current.name} has these values already; the reallocation changes nothing`,
      );
    }
    return { next, changed };
  }

  private async executeProvision(
    by: Name,
    proposal: Proposal,
  ): Promise<Record<string, unknown> | undefined> {
    const meta = { proposalId: proposal.id };
    switch (proposal.kind) {
      case "member": {
        const input = memberToAgentInput(MemberProposalSchema.parse(proposal.charter));
        const { agent } = await this.addAgentUnlocked(by, input, meta);
        return {
          agent: agent.name,
          role: agent.role,
          cli: agent.cli,
          memberships: agent.memberships,
        };
      }
      case "channel": {
        // The proposer wanted the channel, so it follows it, as one who opens a channel does.
        const channel = await this.addChannelUnlocked(
          by,
          ChannelProposalSchema.parse(proposal.charter),
          meta,
          proposal.proposedBy,
        );
        return { channel };
      }
      case "role": {
        const { charter, replaced } = await this.writeRoleUnlocked(
          by,
          RoleCharterSchema.parse(proposal.charter),
          meta,
        );
        return { role: charter.name, replaced };
      }
      case "retirement": {
        const input = RetirementProposalSchema.parse(proposal.charter);
        const { agent, releasedTasks } = await this.retireUnlocked(
          by,
          input.agent,
          input.reason,
          meta,
        );
        return { agent: agent.name, releasedTasks };
      }
      case "skill": {
        const skill = SkillProposalSchema.parse(proposal.charter);
        const replaced = await this.promoteSkillUnlocked(by, proposal, skill, meta);
        return { skill: skill.name, replaced };
      }
      case "archive": {
        const input = ArchiveProposalSchema.parse(proposal.charter);
        const { members } = await this.archiveUnlocked(by, input.project, input.reason, meta);
        return { project: input.project, members };
      }
      case "reallocation": {
        const { next, changed } = await this.reallocatedRole(
          ReallocationProposalSchema.parse(proposal.charter),
        );
        await this.writeRoleUnlocked(by, next, meta);
        return { role: next.name, changed };
      }
      default:
        return undefined;
    }
  }

  /**
   * Publishes a promoted skill under the society's skills, where every citizen's skills index lists
   * it: the folder the board took from its proposer's home. A replacement is the whole skill, so
   * files the new version dropped go with the old one.
   */
  private async promoteSkillUnlocked(
    by: Name,
    proposal: Proposal,
    skill: SkillProposal,
    meta: Record<string, unknown>,
  ): Promise<boolean> {
    const dir = this.paths.societySkill(skill.name);
    const file = this.paths.societySkillFile(skill.name);
    const replaced = await exists(file);
    const taken = proposal.skillFiles;
    const staged = path.join(this.paths.proposalFiles(proposal.id), "SKILL.md");
    if (taken === undefined || !(await exists(staged))) {
      throw new BoardError("INVALID_STATE", `proposal ${proposal.id} holds no skill files`);
    }
    await rm(dir, { recursive: true, force: true });
    await cp(this.paths.proposalFiles(proposal.id), dir, { recursive: true });
    const { body } = await readLooseMarkdown(file);
    // The SKILL.md frontmatter the CLIs' validators accept: name, description, and a metadata map.
    await writeMarkdown(
      file,
      {
        name: skill.name,
        description: skill.summary,
        metadata: {
          proposedBy: proposal.proposedBy,
          promotedBy: by,
          promotedAt: this.now().toISOString(),
          commit: taken.commit,
        },
      },
      body,
    );
    await this.events.append("skill.promoted", by, {
      name: skill.name,
      summary: skill.summary,
      proposedBy: proposal.proposedBy,
      replaced,
      files: taken.files.length,
      ...meta,
    });
    await this.appendMessage(
      SYSTEM_ACTOR.name,
      "general",
      `Skill ${skill.name} ${replaced ? "updated in" : "promoted to"} the society: ${asSentence(skill.summary)} Every citizen's skills index now lists it.`,
    );
    return replaced;
  }

  /**
   * Copies a skill's folder from its proposer's home, as the home's newest commit holds it, into the
   * proposal's folder in the projection, where its deciders read it and from where approval
   * publishes it. Returns what was taken, or why the home could not give it.
   */
  private async takeSkillFolderUnlocked(
    proposal: Proposal,
    name: Name,
  ): Promise<SkillFiles | string> {
    const home = this.paths.agent(proposal.proposedBy);
    const folder = `skills/${name}`;
    const where = `${folder} in ${proposal.proposedBy}'s home`;
    const taken = await this.homes.folder(home, folder);
    if (taken === null || !taken.files.some((entry) => entry.path === "SKILL.md")) {
      return `no ${folder}/SKILL.md in ${proposal.proposedBy}'s home`;
    }
    if (taken.files.length > SKILL_FILES_LIMIT) {
      return `${where} holds ${taken.files.length} files, more than the ${SKILL_FILES_LIMIT} a society skill may`;
    }
    const bytes = taken.files.reduce((sum, entry) => sum + entry.size, 0);
    if (bytes > SKILL_BYTES_LIMIT) {
      return `${where} holds ${megabytes(bytes)} MB, more than the ${megabytes(SKILL_BYTES_LIMIT)} MB a society skill may`;
    }
    const contents = new Map<string, Buffer>();
    for (const entry of taken.files) {
      contents.set(entry.path, await this.homes.blob(home, entry.object));
    }
    const manual = parseLooseMarkdown(contents.get("SKILL.md")?.toString("utf8") ?? "");
    if (manual.error !== null) {
      return `the frontmatter of ${folder}/SKILL.md in ${proposal.proposedBy}'s home does not parse (${manual.error})`;
    }
    const dir = this.paths.proposalFiles(proposal.id);
    await rm(dir, { recursive: true, force: true });
    for (const entry of taken.files) {
      const target = path.join(dir, ...entry.path.split("/"));
      await ensureDir(path.dirname(target));
      await writeFile(target, contents.get(entry.path) ?? Buffer.alloc(0));
      await chmod(target, entry.executable ? 0o755 : 0o644);
    }
    return {
      commit: taken.commit,
      takenAt: this.now().toISOString(),
      files: taken.files.map((entry) => ({
        path: entry.path,
        size: entry.size,
        executable: entry.executable,
      })),
    };
  }

  /** Keeps what was taken of a skill proposal's folder on the proposal, and logs it. */
  private async recordSkillFiles(proposal: Proposal, taken: SkillFiles): Promise<Proposal> {
    const next: Proposal = { ...proposal, skillFiles: taken };
    await this.writeProposal(next);
    await this.events.append("proposal.files_taken", SYSTEM_ACTOR.name, {
      proposalId: proposal.id,
      kind: proposal.kind,
      proposedBy: proposal.proposedBy,
      commit: taken.commit,
      files: taken.files.length,
    });
    return next;
  }

  /**
   * A skill proposal with its folder, for approval: taken now when the turn that filed it ended
   * without it, as when the server restarted before the turn's end was recorded, and refused while
   * that turn is still in flight, since the folder reaches the board only when it ends.
   */
  private async skillFilesForApproval(proposal: Proposal): Promise<Proposal> {
    const name = skillFolderOf(proposal);
    if (name === null || proposal.skillFiles !== undefined) {
      return proposal;
    }
    const cannot = `proposal ${proposal.id} cannot be approved`;
    const filing = this.turnsInFlight().some(
      (turn) => turn.agent === proposal.proposedBy && proposedFrom(proposal.filedFrom, turn),
    );
    if (filing) {
      throw new BoardError(
        "INVALID_STATE",
        `${cannot} until ${proposal.proposedBy}'s turn that proposed it ends, when the board takes the skill's folder from its home`,
      );
    }
    const taken = await this.takeSkillFolderUnlocked(proposal, name);
    if (typeof taken === "string") {
      throw new BoardError("INVALID_STATE", `${cannot}: ${taken}; reject it with that reason`);
    }
    return this.recordSkillFiles(proposal, taken);
  }

  /**
   * Takes the folders of the skills a citizen proposed from a conversation, once the turn there has
   * ended and its runner has pushed the citizen's home. A proposal whose folder the home does not
   * give is rejected by the board with the reason, which wakes the proposer to put it right; while
   * someone is in a turn in the proposal's thread, it stays as it is, and approval meets the reason.
   */
  async takeSkillFiles(
    turn: Pick<TurnRecord, "agent" | "project" | "thread" | "channel" | "place">,
  ): Promise<void> {
    const where = {
      scope: turn.project,
      ...(turn.thread === undefined ? {} : { thread: turn.thread }),
      ...(turn.channel === undefined ? {} : { channel: turn.channel }),
      ...(turn.place === undefined ? {} : { place: turn.place }),
    };
    await this.mutex.run(async () => {
      for (const proposal of await this.listProposals()) {
        const name = skillFolderOf(proposal);
        if (
          name === null ||
          proposal.status !== "proposed" ||
          proposal.skillFiles !== undefined ||
          proposal.proposedBy !== turn.agent ||
          !proposedFrom(proposal.filedFrom, where)
        ) {
          continue;
        }
        const taken = await this.takeSkillFolderUnlocked(proposal, name);
        if (typeof taken !== "string") {
          await this.recordSkillFiles(proposal, taken);
          continue;
        }
        try {
          await this.decideUnlocked(
            SYSTEM_ACTOR,
            proposal.id,
            "rejected",
            `${taken} when the turn that proposed it ended; propose it again once the folder is there`,
          );
        } catch (error) {
          if (!(error instanceof BoardError)) {
            throw error;
          }
        }
      }
    });
  }

  /** A skill proposal's files with their text, as the board took them; none before then. */
  async readSkillFiles(proposalId: Ulid): Promise<SkillFileContent[]> {
    const proposal = await this.readProposal(proposalId);
    const dir = this.paths.proposalFiles(proposal.id);
    const files: SkillFileContent[] = [];
    for (const entry of proposal.skillFiles?.files ?? []) {
      if (!isSafeRelativePath(entry.path)) {
        continue;
      }
      const bytes = await readFile(path.join(dir, ...entry.path.split("/"))).catch(() => null);
      files.push({
        ...entry,
        ...(bytes === null ? { text: null, truncated: false } : skillFileText(bytes)),
      });
    }
    return files;
  }

  /**
   * A society skill's folder as it is published, with each file's text, for the skill's view; an
   * unknown skill, or a folder without a SKILL.md, is not found.
   */
  async readSocietySkillFiles(name: Name): Promise<SkillFileContent[]> {
    const files = await readSkillFolder(this.paths.societySkill(NameSchema.parse(name)));
    if (files === null) {
      throw new BoardError("NOT_FOUND", `the society has no skill ${name}`);
    }
    return files;
  }

  private async validateAddAgent(input: AddAgentInput): Promise<void> {
    if (await exists(this.paths.agentFile(input.name))) {
      throw new BoardError("ALREADY_EXISTS", `agent ${input.name} already exists`);
    }
    await this.readRole(input.role);
    if (input.homeRunner !== undefined) {
      await this.readRunner(input.homeRunner);
    }
    for (const slug of input.memberships ?? []) {
      await this.readActiveProject(slug);
    }
    if ((input.memberships ?? []).length > 0) {
      await this.assertMayJoinProjects(input.name, input.role);
    }
    for (const ref of input.subscriptions ?? []) {
      await this.assertChannelOpen(ref);
    }
  }

  private async addAgentUnlocked(
    by: Name,
    input: AddAgentInput,
    meta: Record<string, unknown>,
  ): Promise<{ agent: Agent; token: string }> {
    const charter = await this.readRole(input.role);
    const memberships = [...(input.memberships ?? [])];
    const defaultSubscriptions: ChannelRef[] = [
      "general",
      ...memberships.map((slug) => channelRef(slug, "general")),
      ...(charter.wakeTriggers.includes(OPS_WAKE_TRIGGER) ? OPS_CHANNELS : []),
      ...(charter.wakeTriggers.includes(FRONT_DESK_TRIGGER) ? FRONT_DESK_CHANNELS : []),
    ];
    const subscriptions = [...new Set([...defaultSubscriptions, ...(input.subscriptions ?? [])])];
    const token = mintToken();
    const agent: Agent = AgentSchema.parse({
      name: input.name,
      role: input.role,
      cli: input.cli,
      ...(input.model === undefined ? {} : { model: input.model }),
      ...(input.homeRunner === undefined ? {} : { homeRunner: input.homeRunner }),
      memberships,
      subscriptions,
      status: "active",
      createdAt: this.now().toISOString(),
      tokenHash: hashToken(token),
    });
    await this.writeAgentHome(agent, charter, input.seedInstructions);
    for (const slug of memberships) {
      await this.updateProject(slug, (project) => ({
        ...project,
        members: [...new Set([...project.members, agent.name])],
      }));
    }
    await this.events.append("agent.added", by, {
      name: agent.name,
      role: agent.role,
      cli: agent.cli,
      memberships,
      ...meta,
    });
    return { agent, token };
  }

  private async validateAddChannel(input: AddChannelInput): Promise<void> {
    const place =
      input.project === null ? await this.society() : await this.readActiveProject(input.project);
    const ref = channelRef(input.project, input.name);
    if (place.channels.includes(input.name)) {
      throw new BoardError("ALREADY_EXISTS", `channel ${ref} already exists`);
    }
    // Its folder still holds the archived channel's history, which a new one would take over.
    if (place.archivedChannels.some((each) => each.name === input.name)) {
      throw new BoardError(
        "ALREADY_EXISTS",
        `channel ${ref} was archived; open the new one under another name`,
      );
    }
  }

  /**
   * Opens a channel, which `opener` follows from the start: the citizen who opened it or proposed
   * it. Nobody else is subscribed, and the user, who reads channels directly, follows nothing.
   */
  private async addChannelUnlocked(
    by: Name,
    input: AddChannelInput,
    meta: Record<string, unknown>,
    opener: Name,
  ): Promise<ChannelRef> {
    const ref = channelRef(input.project, input.name);
    if (input.project === null) {
      const doc = await readMarkdown(this.paths.societyFile(), SocietySchema);
      await writeMarkdown(
        this.paths.societyFile(),
        { ...doc.data, channels: [...doc.data.channels, input.name] },
        doc.body,
      );
      await ensureDir(this.paths.societyChannel(input.name));
    } else {
      const project = input.project;
      await this.updateProject(project, (current) => ({
        ...current,
        channels: [...current.channels, input.name],
      }));
      await ensureDir(this.paths.projectChannel(project, input.name));
    }
    const follower = await this.readAgent(opener).catch(() => null);
    const follows =
      follower !== null && follower.status === "active" && follower.role !== USER_ROLE;
    if (follows) {
      await this.updateAgent(opener, (agent) => ({
        ...agent,
        subscriptions: [...new Set([...agent.subscriptions, ref])],
      }));
      await this.refreshMember(opener);
    }
    await this.events.append("channel.added", by, {
      channel: ref,
      purpose: input.purpose,
      ...(follows ? { followedBy: opener } : {}),
      ...meta,
    });
    // Notices of what the board did, like a landed merge's: posted as whoever opened it, one read
    // as a post by the user and woke the front desk for nothing. The purpose is free text, whose
    // mentions a board-authored post would wake. The place's general is where its members learn
    // of the channel and choose to follow it.
    const purpose = withoutMentions(input.purpose);
    await this.appendMessage(SYSTEM_ACTOR.name, ref, `Channel ${ref} opened: ${purpose}`);
    await this.appendMessage(
      SYSTEM_ACTOR.name,
      channelRef(input.project, "general"),
      `Channel ${ref} opened by ${by}: ${asSentence(purpose)} Subscribe to it to follow its posts; its tasks and mentions reach whoever they concern either way.`,
    );
    return ref;
  }

  /**
   * Ends a channel: its open threads close, its followers stop following it, and it leaves the
   * place's channels for its archived ones, where its history stays readable. The notice is the
   * board's and leaves the reason out, since a board-authored mention would wake whoever it names.
   */
  private async archiveChannelUnlocked(
    actor: Actor,
    ref: ChannelRef,
    reason: string,
  ): Promise<ArchivedChannel> {
    const by = actor.name;
    const { project, channel } = parseChannelRef(ref);
    if (isBoardChannel(project, channel)) {
      throw new BoardError("FORBIDDEN", `the board itself uses ${ref}, so it is never archived`);
    }
    await this.assertChannelOpen(ref);
    if (project !== null) {
      const inPlay = (await this.listTasks(project)).filter(
        (task) => task.channel === channel && task.status !== "done" && task.status !== "abandoned",
      );
      if (inPlay.length > 0) {
        throw new BoardError(
          "INVALID_STATE",
          `${inPlay.length} task(s) filed in ${ref} are still in play: ${inPlay.map((task) => task.id).join(", ")}`,
        );
      }
    }
    const ts = this.now().toISOString();
    const threads = project === null ? this.paths.societyThreads() : this.paths.threads(project);
    const closing = await this.openThreadIds(threads, (thread) => thread.channel === ref);
    const scope = project ?? SOCIETY_SCOPE;
    this.assertNoTurnCut(
      actor,
      `${ref} cannot be archived`,
      (turn) =>
        (turn.channel === channel && turn.scope === scope) ||
        (turn.thread !== undefined && closing.has(turn.thread)),
    );
    const threadsClosed: Ulid[] = [];
    for (const file of await listFiles(threads)) {
      const doc = await readMarkdown(path.join(threads, file), ThreadFrontmatterSchema);
      if (doc.data.channel !== ref || doc.data.state !== "open") {
        continue;
      }
      await this.writeThread(threads, {
        ...doc.data,
        body: doc.body,
        state: "closed",
        closedBy: by,
        closedAt: ts,
      });
      await this.events.append("thread.closed", by, {
        threadId: doc.data.id,
        channel: ref,
        ended: "archived",
      });
      threadsClosed.push(doc.data.id);
    }
    const unsubscribed: Name[] = [];
    for (const agent of await this.listAgents()) {
      if (agent.subscriptions.includes(ref)) {
        await this.updateAgent(agent.name, (a) => ({
          ...a,
          subscriptions: a.subscriptions.filter((each) => each !== ref),
        }));
        await this.refreshMember(agent.name);
        unsubscribed.push(agent.name);
      }
    }
    const archived: ArchivedChannel = { name: channel, at: ts, by, reason };
    if (project === null) {
      const doc = await readMarkdown(this.paths.societyFile(), SocietySchema);
      await writeMarkdown(
        this.paths.societyFile(),
        {
          ...doc.data,
          channels: doc.data.channels.filter((name) => name !== channel),
          archivedChannels: [...doc.data.archivedChannels, archived],
        },
        doc.body,
      );
    } else {
      await this.updateProject(project, (current) => ({
        ...current,
        channels: current.channels.filter((name) => name !== channel),
        archivedChannels: [...current.archivedChannels, archived],
      }));
    }
    await this.endCronsUnlocked(
      by,
      `${ref} was archived`,
      (cron) =>
        (cron.scope === scope && cron.channel === channel) ||
        (cron.thread !== undefined && threadsClosed.includes(cron.thread)),
    );
    await this.events.append("channel.archived", by, {
      channel: ref,
      reason,
      threadsClosed,
      unsubscribed,
    });
    await this.appendMessage(
      SYSTEM_ACTOR.name,
      channelRef(project, "general"),
      `Channel ${ref} is archived by ${by}. Its posts, threads, and tasks stay readable; nothing more is posted or filed there.`,
    );
    return archived;
  }

  /** A role becomes a society role only while none of its members is in a project. */
  private async validateRole(charter: RoleCharter): Promise<void> {
    if (charter.name === USER_ROLE) {
      throw new BoardError("FORBIDDEN", "the user charter is not subject to proposals");
    }
    if (!charter.societyScope) {
      return;
    }
    const inProjects = (await this.listAgents()).filter(
      (agent) =>
        agent.role === charter.name && agent.status === "active" && agent.memberships.length > 0,
    );
    if (inProjects.length > 0) {
      throw new BoardError(
        "INVALID_STATE",
        `a society role has no members in projects; ${inProjects.map((agent) => agent.name).join(", ")} must leave them first`,
      );
    }
  }

  /**
   * A society role, one that keeps watch over the whole society (`societyScope`), is never a member
   * of a project; the user, who takes no turns, joins the projects it creates.
   */
  private async assertMayJoinProjects(name: Name, role: Name): Promise<void> {
    if (role !== USER_ROLE && (await this.readRole(role)).societyScope) {
      throw new BoardError(
        "INVALID_STATE",
        `${name} is a ${role}, a society role, and never joins a project`,
      );
    }
  }

  private async writeRoleUnlocked(
    by: Name,
    charter: RoleCharter,
    meta: Record<string, unknown>,
  ): Promise<{ charter: RoleCharter; replaced: boolean }> {
    const file = this.paths.role(charter.name);
    const replaced = await exists(file);
    await writeMarkdown(file, charter, `# ${charter.name}\n\n${charter.purpose}\n`);
    this.roleCache.set(charter.name, charter);
    await this.events.append("role.added", by, {
      name: charter.name,
      replaced,
      verbs: charter.verbs,
      maxReplicas: charter.maxReplicas,
      backlogThreshold: charter.backlogThreshold,
      ...meta,
    });
    if (replaced) {
      await this.refreshAgentRoles(charter);
    }
    return { charter, replaced };
  }

  /** A project may be archived while it is active and no task there is in play. */
  private async validateArchive(slug: Name): Promise<void> {
    await this.readActiveProject(slug);
    const inPlay = (await this.listTasks(slug)).filter(
      (task) => task.status === "open" || task.status === "claimed",
    );
    if (inPlay.length > 0) {
      throw new BoardError(
        "INVALID_STATE",
        `project ${slug} has ${inPlay.length} task(s) in play (${inPlay.map((task) => task.id).join(", ")}); finish or abandon them, or file them again in another project, before archiving it`,
      );
    }
  }

  /**
   * Every member leaves, every open thread on its channels closes, every citizen's conversation of
   * its channels in the society scope ends with the crons there, and the project is marked; its
   * files, repository, and history stay. The notice is the board's, since the reason is free text
   * a proposer wrote and a board-authored mention would wake whoever it names.
   */
  private async archiveUnlocked(
    by: Name,
    slug: Name,
    reason: string,
    meta: Record<string, unknown>,
  ): Promise<{ project: Project; members: Name[] }> {
    const current = await this.readProject(slug);
    const ts = this.now().toISOString();
    // The project's list and the members' own records both say who belongs; the user joins every
    // project it creates on its record alone.
    const members = [
      ...new Set([
        ...current.members,
        ...(await this.listAgents())
          .filter((agent) => agent.memberships.includes(slug))
          .map((agent) => agent.name),
      ]),
    ].toSorted((a, b) => a.localeCompare(b));
    for (const name of members) {
      await this.updateAgent(name, (agent) => ({
        ...agent,
        memberships: agent.memberships.filter((each) => each !== slug),
        subscriptions: agent.subscriptions.filter((ref) => parseChannelRef(ref).project !== slug),
      }));
      await this.refreshMember(name);
      await this.events.append("agent.left", by, { name, project: slug, releasedTasks: [] });
    }
    const threads = this.paths.threads(slug);
    const threadsClosed: Ulid[] = [];
    for (const file of await listFiles(threads)) {
      const doc = await readMarkdown(path.join(threads, file), ThreadFrontmatterSchema);
      if (doc.data.state !== "open") {
        continue;
      }
      await this.writeThread(threads, {
        ...doc.data,
        body: doc.body,
        state: "closed",
        closedBy: by,
        closedAt: ts,
      });
      await this.events.append("thread.closed", by, {
        threadId: doc.data.id,
        channel: doc.data.channel,
        ended: "archived",
      });
      threadsClosed.push(doc.data.id);
    }
    await this.endCronsUnlocked(
      by,
      `project ${slug} was archived`,
      (cron) =>
        cron.scope === slug ||
        cron.place === slug ||
        (cron.thread !== undefined && threadsClosed.includes(cron.thread)),
    );
    const project = await this.updateProject(slug, (p) => ({
      ...p,
      members: [],
      archived: { at: ts, by, reason },
    }));
    await this.events.append("project.archived", by, {
      slug,
      reason,
      members,
      threadsClosed,
      ...meta,
    });
    await this.appendMessage(
      SYSTEM_ACTOR.name,
      "general",
      `Project ${slug} is archived by ${by}. Its files and history stay; nothing more is posted, filed, or joined there.`,
    );
    return { project, members };
  }

  private async validateRetire(name: Name): Promise<void> {
    const agent = await this.readAgent(name);
    if (agent.role === USER_ROLE) {
      throw new BoardError("FORBIDDEN", "the user cannot be retired");
    }
    if (agent.status === "retired") {
      throw new BoardError("INVALID_STATE", `${name} is already retired`);
    }
  }

  private async retireUnlocked(
    by: Name,
    name: Name,
    reason: string,
    meta: Record<string, unknown>,
  ): Promise<{ agent: Agent; releasedTasks: Ulid[] }> {
    const current = await this.readAgent(name);
    const ts = this.now().toISOString();
    const releasedTasks: Ulid[] = [];
    for (const task of await this.heldClaims(name)) {
      await this.writeTask(task.project, {
        ...task,
        status: "open",
        claimedBy: undefined,
        leaseExpiresAt: undefined,
        stageSince: ts,
        updatedAt: ts,
      });
      await this.events.append("task.released", by, {
        taskId: task.id,
        project: task.project,
        releasedFrom: name,
        reason: "retired",
      });
      releasedTasks.push(task.id);
    }
    const agent = await this.updateAgent(name, (a) => ({
      ...a,
      status: "retired",
      retiredAt: ts,
      retiredReason: reason,
    }));
    for (const slug of agent.memberships) {
      await this.updateProject(slug, (project) => ({
        ...project,
        members: project.members.filter((member) => member !== name),
      }));
      const sessions = path.join(this.paths.agentProject(name, slug), "sessions.json");
      if (await exists(sessions)) {
        const archived = `sessions.archived.${ts.replace(/[:.]/g, "-")}.json`;
        await rename(sessions, path.join(this.paths.agentProject(name, slug), archived));
      }
    }
    this.tokenIndex.delete(current.tokenHash);
    await this.refreshMember(name);
    await this.endCronsUnlocked(by, `${name} was retired`, (cron) => cron.agent === name);
    await this.events.append("agent.retired", by, {
      name,
      role: agent.role,
      reason,
      releasedTasks,
      ...meta,
    });
    const released =
      releasedTasks.length === 0
        ? ""
        : ` Released ${releasedTasks.length} claimed task(s) back to open.`;
    await this.appendMessage(
      SYSTEM_ACTOR.name,
      "general",
      `Citizen ${name} (${agent.role}) is retired by ${by}.${released}`,
    );
    return { agent, releasedTasks };
  }

  /**
   * Writes one message and its event, unless `idempotencyKey` names one the author stored there
   * already, which is answered instead. Callers hold the mutex and have authorized the author.
   */
  private async appendMessage(
    author: Name,
    channel: ChannelRef,
    body: string,
    notice?: MessageNotice,
    options: { idempotencyKey?: string | undefined } = {},
  ): Promise<Message> {
    await this.assertChannelOpen(channel);
    const dir = this.paths.channelDir(channel);
    const { idempotencyKey } = options;
    if (idempotencyKey !== undefined) {
      const stored = await this.keyedPost(dir, author, idempotencyKey, body);
      if (stored !== null) {
        return stored;
      }
    }
    return this.writeMessage(
      dir,
      {
        author,
        channel,
        ...(notice === undefined ? {} : { notice }),
        ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      },
      body,
    );
  }

  /** A thread's message carries the thread's channel; a caller naming another channel is refused. */
  private async appendThreadMessage(
    author: Name,
    threadId: Ulid,
    body: string,
    options: {
      channel?: ChannelRef | undefined;
      step?: MessageStep;
      idempotencyKey?: string | undefined;
    } = {},
  ): Promise<Message> {
    const { thread, threads } = await this.findThreadFile(threadId);
    if (thread.state !== "open") {
      throw new BoardError("INVALID_STATE", `thread ${threadId} is closed`);
    }
    if (options.channel !== undefined && options.channel !== thread.channel) {
      throw new BoardError(
        "VALIDATION",
        `thread ${threadId} belongs to ${thread.channel}; leave channel out or pass that one`,
      );
    }
    const dir = this.paths.threadMessages(threads, threadId);
    const { idempotencyKey } = options;
    if (idempotencyKey !== undefined) {
      const stored = await this.keyedPost(dir, author, idempotencyKey, body);
      if (stored !== null) {
        return stored;
      }
    }
    return this.writeMessage(
      dir,
      {
        author,
        channel: thread.channel,
        thread: threadId,
        ...(options.step === undefined ? {} : { step: options.step }),
        ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      },
      body,
    );
  }

  private async writeMessage(
    dir: string,
    head: {
      author: Name;
      channel: ChannelRef;
      thread?: Ulid;
      closes?: Ulid;
      step?: MessageStep;
      notice?: MessageNotice;
      idempotencyKey?: string;
    },
    body: string,
  ): Promise<Message> {
    const frontmatter: MessageFrontmatter = MessageFrontmatterSchema.parse({
      id: this.newId(),
      ...head,
      ts: this.now().toISOString(),
      mentions: postMentions(body),
    });
    const { author } = head;
    const text = await writeMarkdown(
      this.paths.messageFile(dir, frontmatter.id, author),
      frontmatter,
      body,
    );
    // Held as a read of the file gives it, before the event that makes readers read it again.
    const written = parseMarkdown(text, MessageFrontmatterSchema);
    this.noteRead({
      kind: "message",
      folder: dir,
      message: { ...written.data, body: written.body },
    });
    await this.events.append("message.posted", author, {
      id: frontmatter.id,
      channel: frontmatter.channel,
      thread: frontmatter.thread ?? null,
      mentions: frontmatter.mentions,
      step: frontmatter.step ?? null,
    });
    return { ...frontmatter, body };
  }

  private async publishSignalUnlocked(signal: OpsSignal): Promise<BoardEvent> {
    return this.events.append("ops.signal", SYSTEM_ACTOR.name, OpsSignalSchema.parse(signal));
  }

  /** A channel that exists, open or archived, and the record of its archive when it has one. */
  private async assertChannelExists(ref: ChannelRef): Promise<ArchivedChannel | undefined> {
    const parsed = parseChannelRef(ref);
    const place =
      parsed.project === null ? await this.society() : await this.readProject(parsed.project);
    if (place.channels.includes(parsed.channel)) {
      return undefined;
    }
    const archived = place.archivedChannels.find((each) => each.name === parsed.channel);
    if (archived === undefined) {
      throw new BoardError(
        "NOT_FOUND",
        parsed.project === null ? `society channel ${ref} not found` : `channel ${ref} not found`,
      );
    }
    return archived;
  }

  /** Whether a channel exists and is not archived, its conversations still going. */
  async channelOpen(ref: ChannelRef): Promise<boolean> {
    try {
      return (await this.assertChannelExists(ref)) === undefined;
    } catch {
      return false;
    }
  }

  /**
   * Whether a project exists and is not archived, so citizens' conversations of its channels in
   * the society scope are still going.
   */
  async projectLive(slug: Name): Promise<boolean> {
    try {
      return (await this.readProject(slug)).archived === undefined;
    } catch {
      return false;
    }
  }

  /**
   * A channel that takes new posts, threads, tasks, and followers: it exists, it is not archived,
   * and its project is not archived.
   */
  private async assertChannelOpen(ref: ChannelRef): Promise<void> {
    if ((await this.assertChannelExists(ref)) !== undefined) {
      throw new BoardError("INVALID_STATE", `channel ${ref} is archived`);
    }
    const { project } = parseChannelRef(ref);
    if (project !== null) {
      await this.readActiveProject(project);
    }
  }

  private assertInPlay(task: Task): void {
    if (task.status === "done" || task.status === "abandoned") {
      throw new BoardError("INVALID_TRANSITION", `task ${task.id} is ${task.status}`);
    }
    if (task.completing) {
      throw new BoardError("INVALID_STATE", `task ${task.id} is completing`);
    }
  }

  private assertMayGate(actor: Actor, what: string): void {
    if (!PLANNING_ROLES.includes(actor.role)) {
      throw new BoardError(
        "FORBIDDEN",
        `only the user, the steward, and the concierge may ${what}; ask one of them in the task's thread, with a mention`,
      );
    }
  }

  /** The user holds anything; everyone else must be a project member the current stage admits. */
  private async assertMayHold(actor: Actor, task: Task): Promise<void> {
    if (actor.role === USER_ROLE) {
      return;
    }
    const agent = await this.readAgent(actor.name);
    if (!agent.memberships.includes(task.project)) {
      throw new BoardError(
        "FORBIDDEN",
        `${actor.name} is not a member of ${task.project}; join it first`,
      );
    }
    if (mayHoldStage(actor, task)) {
      return;
    }
    const stage = currentStage(task);
    const which = stage === undefined ? task.stage : `stage ${stage.id} "${stage.name}"`;
    const why =
      stage?.agent !== undefined && stage.agent !== actor.name
        ? `is assigned to ${stage.agent}`
        : stage?.role !== undefined && stage.role !== actor.role
          ? `is for the ${stage.role} role`
          : "is gated: nobody who held an earlier stage may hold it";
    throw new BoardError("FORBIDDEN", `${which} ${why}`);
  }

  /** A stage may name any role, so a missing one surfaces as a role gap; a named citizen must exist. */
  /**
   * A stage may name only an active member of its task's project, who alone could claim it, or the
   * user, who may hold any stage; a name the stage could never be held by is refused when planned.
   */
  private async validateAssignees(
    project: Name,
    stages: readonly { agent?: Name | undefined }[],
  ): Promise<void> {
    for (const stage of stages) {
      if (stage.agent === undefined || stage.agent === USER_NAME) {
        continue;
      }
      const agent = await this.readAgent(stage.agent);
      if (agent.status !== "active") {
        throw new BoardError("INVALID_STATE", `${stage.agent} is retired`);
      }
      if (!agent.memberships.includes(project)) {
        throw new BoardError(
          "INVALID_STATE",
          `${stage.agent} is not a member of ${project}, so could never hold the stage; add them to the project first, or assign the stage to a role`,
        );
      }
    }
  }

  private leaseEnd(now: Date): string {
    return new Date(now.getTime() + this.leaseMs).toISOString();
  }

  /**
   * The lease a holder's own crons in the task's thread keep its claim to, when later than the one
   * it has, else null. While one of them is pending, the lease is renewed for a full lease once less
   * than half is left, so it never lapses between fires that may be hours apart; once every one is
   * paused, ended, or failed at its latest fire with nothing catching it up (`cronStoppedAt`), it
   * runs a full lease from when the last of them stopped.
   */
  private keptLease(task: Task, crons: readonly Cron[], now: Date): string | null {
    if (task.leaseExpiresAt === undefined) {
      return null;
    }
    const lease = Date.parse(task.leaseExpiresAt);
    let pending = false;
    let stopped: number | null = null;
    for (const cron of crons) {
      if (cron.agent !== task.claimedBy || !firesInTask(cron, task)) {
        continue;
      }
      const at = cronStoppedAt(cron);
      if (at === null) {
        pending = true;
      } else {
        stopped = Math.max(stopped ?? 0, Date.parse(at));
      }
    }
    const kept = pending
      ? lease - now.getTime() < this.leaseMs / 2
        ? now.getTime() + this.leaseMs
        : lease
      : stopped === null
        ? lease
        : stopped + this.leaseMs;
    return kept > lease ? new Date(kept).toISOString() : null;
  }

  /**
   * The lease a holder keeps while the user's pause, or the limit of its CLI or its model's pool,
   * holds its turns in the task's project (`heldOn`), when later than the one it has, else null. It is renewed for a full
   * lease once less than half is left, as for a pending cron, so it never lapses while the holder
   * cannot take a turn there, and after the resume or the reset the holder has at least half a
   * lease to come back to it.
   */
  private async pausedLease(
    task: Task,
    runners: readonly Runner[],
    runner: Name | undefined,
    now: Date,
  ): Promise<string | null> {
    if (task.claimedBy === undefined || task.leaseExpiresAt === undefined) {
      return null;
    }
    const holder = await this.readAgent(task.claimedBy).catch(() => null);
    if (holder === null || !heldOn(runners, runner, holder, now)) {
      return null;
    }
    const lease = Date.parse(task.leaseExpiresAt);
    return lease - now.getTime() < this.leaseMs / 2 ? this.leaseEnd(now) : null;
  }

  private leaseExpired(task: Task, now: Date): boolean {
    return (
      task.leaseExpiresAt !== undefined && new Date(task.leaseExpiresAt).getTime() <= now.getTime()
    );
  }

  private async writeTask(project: Name, task: Task): Promise<Task> {
    const { body, ...frontmatter } = task;
    const clean = Object.fromEntries(
      Object.entries(frontmatter).filter(([, value]) => value !== undefined),
    );
    const data = TaskFrontmatterSchema.parse(clean);
    await writeMarkdown(this.paths.task(project, task.id), data, body);
    this.noteRead({ kind: "task", project, id: task.id });
    this.metricsTasks.delete(task.id);
    this.taskWrites += 1;
    return { ...data, body };
  }

  /** Writes a task that has just ended, done or abandoned; its thread, if open, closes with it. */
  private async writeEndedTask(by: Name, project: Name, task: Task): Promise<Task> {
    const written = await this.writeTask(project, task);
    await this.endThreadOf(task.id, by, task.status);
    return written;
  }

  private async writeProposal(proposal: Proposal): Promise<void> {
    const { body, ...frontmatter } = proposal;
    const clean = Object.fromEntries(
      Object.entries(frontmatter).filter(([, value]) => value !== undefined),
    );
    await writeMarkdown(
      this.paths.proposal(proposal.id),
      ProposalFrontmatterSchema.parse(clean),
      body,
    );
  }

  /**
   * Records a decision and, on approval, provisions what the proposal asked for in the same
   * transaction: the member exists, the channel is open, the charter is written, the agent is
   * retired. Validation runs before any write, so an impossible provision fails the decision.
   */
  private async decide(
    actor: Actor,
    proposalId: Ulid,
    outcome: "approved" | "rejected",
    reason?: string,
  ): Promise<Decision> {
    return this.mutex.run(() => this.decideUnlocked(actor, proposalId, outcome, reason));
  }

  private async decideUnlocked(
    actor: Actor,
    proposalId: Ulid,
    outcome: "approved" | "rejected",
    reason?: string,
  ): Promise<Decision> {
    const filed = await this.readProposal(proposalId);
    if (filed.status !== "proposed") {
      throw new BoardError("INVALID_STATE", `proposal ${proposalId} is already ${filed.status}`);
    }
    if (filed.proposedBy === actor.name) {
      throw new BoardError("FORBIDDEN", "a proposer never decides its own proposal");
    }
    const approvers = proposalApprovers(filed.kind, filed.charter);
    if (!approvers.includes(actor.role)) {
      throw new BoardError(
        "FORBIDDEN",
        `a ${filed.kind} proposal requires one of: ${approvers.join(", ")}`,
      );
    }
    if (outcome === "approved") {
      await this.validateProvision(filed.kind, filed.charter);
    }
    this.assertNoTurnCut(
      actor,
      `proposal ${proposalId} cannot be decided`,
      (turn) => turn.thread === proposalId,
    );
    // The decision is posted there, so a proposal without its thread is refused before any write.
    const thread = await this.proposalThreadUnlocked(filed);
    if (outcome === "approved" && filed.kind === "archive") {
      await this.assertProjectQuiet(actor, ArchiveProposalSchema.parse(filed.charter).project);
    }
    const proposal = outcome === "approved" ? await this.skillFilesForApproval(filed) : filed;
    const ts = this.now().toISOString();
    const decision: Decision = DecisionSchema.parse({
      id: this.newId(),
      proposalId,
      decidedBy: actor.name,
      outcome,
      ...(reason === undefined ? {} : { reason }),
      ts,
    });
    await writeMarkdown(this.paths.decision(decision.id), decision, reason ?? "");
    const provision =
      outcome === "approved" ? await this.executeProvision(actor.name, proposal) : undefined;
    const status: ProposalStatus =
      outcome === "rejected" ? "rejected" : provision === undefined ? "approved" : "provisioned";
    await this.writeProposal({
      ...proposal,
      status,
      decidedBy: actor.name,
      decidedAt: ts,
      ...(reason === undefined ? {} : { reason }),
      ...(provision === undefined ? {} : { provisionedAt: ts, provision }),
    });
    await this.events.append("proposal.decided", actor.name, {
      proposalId,
      outcome,
      kind: proposal.kind,
      proposedBy: proposal.proposedBy,
      ...(proposal.filedFrom === undefined ? {} : { filedFrom: proposal.filedFrom }),
    });
    if (provision !== undefined) {
      await this.events.append("proposal.provisioned", actor.name, {
        proposalId,
        kind: proposal.kind,
        ...provision,
      });
    }
    const verdict = outcome === "approved" ? "Approved" : "Rejected";
    const why = reason === undefined ? "" : ` Reason: ${asSentence(reason)}`;
    const result =
      provision === undefined
        ? ""
        : ` Provisioned: ${Object.entries(provision)
            .map(([key, value]) => `${key} ${plain(value)}`)
            .join(", ")}.`;
    // The decision is the proposal's last post, a step that wakes no front desk, and it ends
    // the thread; the scheduler wakes the proposer from the event.
    const post = `${verdict}: ${asSentence(describeCharter(proposal.kind, proposal.charter))}${why}${result}`;
    // The board's own decision quotes the proposer's words, whose mentions would wake as the board's.
    await this.appendThreadMessage(
      actor.name,
      thread.id,
      actor.name === SYSTEM_ACTOR.name ? withoutMentions(post) : post,
      { step: { action: outcome } },
    );
    await this.endThreadOf(proposalId, actor.name, outcome);
    return decision;
  }

  /** The opener, the people of its subject, and anyone who posted in it; mentions reach the rest. */
  private async participatesInThread(
    actor: Actor,
    thread: Thread,
    threads: string,
  ): Promise<boolean> {
    if (thread.openedBy === actor.name || (await this.involvedIn(actor, thread.subject))) {
      return true;
    }
    const folder = this.paths.threadMessages(threads, thread.id);
    if (this.reads !== null) {
      return this.reads.wroteIn(folder, actor.name);
    }
    const files = await listFiles(folder);
    return files.some((file) => authorOfFile(file) === actor.name);
  }

  /**
   * A task's creator, holder, everyone named on or holding a stage, and, while the current stage
   * waits, the project's members who may take it, so the note that handed it over reaches them; a
   * proposal's proposer, its decider, and the roles that may decide it.
   */
  private async involvedIn(actor: Actor, subject: ThreadSubject | undefined): Promise<boolean> {
    try {
      if (subject?.kind === "task") {
        const { task } = await this.findTask(subject.id);
        if (
          task.claimedBy === actor.name ||
          task.createdBy === actor.name ||
          task.stages.some(
            (stage) => stage.agent === actor.name || stage.holders.includes(actor.name),
          )
        ) {
          return true;
        }
        return await this.mayTakeStage(actor, task);
      }
      if (subject?.kind === "proposal") {
        const proposal = await this.readProposal(subject.id);
        if (
          proposal.proposedBy === actor.name ||
          proposal.decidedBy === actor.name ||
          proposalApprovers(proposal.kind, proposal.charter).includes(actor.role)
        ) {
          return true;
        }
        // Readers of operations signals take part in every proposal, so none proposes blind to one.
        return (await this.readRole(actor.role)).wakeTriggers.includes(OPS_WAKE_TRIGGER);
      }
    } catch {
      return false;
    }
    return false;
  }

  /** Whether a task's current stage waits for a holder and the member may take it. */
  private async mayTakeStage(actor: Actor, task: Task): Promise<boolean> {
    if (task.status !== "open" || task.completing) {
      return false;
    }
    const agent = await this.readAgent(actor.name);
    return agent.memberships.includes(task.project) && mayHoldStage(actor, task);
  }

  /**
   * Which of a thread's posts count toward a reader's heartbeat (see `unreadByConversation`). A
   * thread, or a task, the board cannot find counts as an open topic's would.
   */
  private async threadCount(actor: Actor, id: Ulid): Promise<ThreadCount> {
    const found = await this.tryFindThread(id);
    if (found?.thread.state === "closed") {
      return "none";
    }
    const subject = found?.thread.subject;
    const task =
      subject?.kind === "task"
        ? await this.findTask(subject.id).then(
            (location) => location.task,
            () => null,
          )
        : null;
    if (task === null) {
      return "every";
    }
    const stageIsTheirs =
      task.status === "claimed"
        ? task.claimedBy === actor.name
        : await this.mayTakeStage(actor, task);
    if (stageIsTheirs) {
      return "every";
    }
    return task.createdBy === actor.name ? "asks-user" : "asked";
  }

  private async threadScopes(): Promise<string[]> {
    const projects = await listDirs(this.paths.projects());
    return [this.paths.societyThreads(), ...projects.map((slug) => this.paths.threads(slug))];
  }

  /** A thread as the reads find it: in the read index once it is seeded, else by its file. */
  private async tryFindThread(id: Ulid): Promise<FoundThread | null> {
    return this.reads === null ? this.tryFindThreadFile(id) : (this.reads.thread(id) ?? null);
  }

  /**
   * A thread by its file, as every write finds the thread it writes to or checks, so a write never
   * acts on a thread whose file is gone, whatever the read index holds.
   */
  private async tryFindThreadFile(id: Ulid): Promise<FoundThread | null> {
    for (const threads of await this.threadScopes()) {
      const file = this.paths.threadFile(threads, id);
      if (await exists(file)) {
        const doc = await readMarkdown(file, ThreadFrontmatterSchema);
        return { thread: { ...doc.data, body: doc.body }, threads };
      }
    }
    return null;
  }

  private async findThread(id: Ulid): Promise<FoundThread> {
    return orNotFound(await this.tryFindThread(id), id);
  }

  private async findThreadFile(id: Ulid): Promise<FoundThread> {
    return orNotFound(await this.tryFindThreadFile(id), id);
  }

  private async writeThread(threads: string, thread: Thread): Promise<Thread> {
    const { body, ...frontmatter } = thread;
    const clean = Object.fromEntries(
      Object.entries(frontmatter).filter(([, value]) => value !== undefined),
    );
    const data = ThreadFrontmatterSchema.parse(clean);
    const text = await writeMarkdown(this.paths.threadFile(threads, thread.id), data, body);
    const written = parseMarkdown(text, ThreadFrontmatterSchema);
    this.noteRead({ kind: "thread", threads, thread: { ...written.data, body: written.body } });
    return { ...data, body };
  }

  /** A thread with a subject closes, without a summary, when its subject ends. */
  private async endThreadOf(subjectId: Ulid, by: Name, ended: string): Promise<void> {
    const found = await this.tryFindThreadFile(subjectId);
    if (found === null || found.thread.state !== "open") {
      return;
    }
    await this.writeThread(found.threads, {
      ...found.thread,
      state: "closed",
      closedBy: by,
      closedAt: this.now().toISOString(),
    });
    await this.events.append("thread.closed", by, {
      threadId: subjectId,
      channel: found.thread.channel,
      ended,
    });
    await this.endCronsUnlocked(
      by,
      `its thread closed: its ${found.thread.subject?.kind ?? "subject"} was ${ended}`,
      (cron) => cron.thread === subjectId,
    );
  }

  /**
   * The messages in a folder after `since` and, when given, up to `upto`, oldest first: from the
   * read index once it is seeded, else from the folder's files.
   */
  private async readMessagesIn(dir: string, since: Ulid | null, upto?: Ulid): Promise<Message[]> {
    return this.reads?.messagesIn(dir, since, upto) ?? this.readMessageFiles(dir, since, upto);
  }

  /** The id of a thread's first message: none while it has none or the board can't find it. */
  private async firstInThread(id: Ulid): Promise<Ulid | null> {
    const found = await this.tryFindThread(id);
    if (found === null) {
      return null;
    }
    const dir = this.paths.threadMessages(found.threads, id);
    if (this.reads !== null) {
      return this.reads.firstIn(dir)?.id ?? null;
    }
    return (await listFiles(dir))[0]?.slice(0, 26) ?? null;
  }

  /** `readMessagesIn` from the folder's files, read by name first. */
  private async readMessageFiles(dir: string, since: Ulid | null, upto?: Ulid): Promise<Message[]> {
    const messages: Message[] = [];
    for (const file of await listFiles(dir)) {
      const id = file.slice(0, 26);
      if ((since !== null && id <= since) || (upto !== undefined && id > upto)) {
        continue;
      }
      const doc = await readMarkdown(path.join(dir, file), MessageFrontmatterSchema);
      messages.push({ ...doc.data, body: doc.body });
    }
    return messages;
  }

  /**
   * Every message newer than `since`, and no newer than `upto` when given: from the read index in
   * id order once it is seeded, else from the files as `iterateMessages` reads them.
   */
  private async *messagesBetween(since: Ulid | null, upto?: Ulid): AsyncGenerator<Message> {
    if (this.reads !== null) {
      yield* this.reads.messagesBetween(since, upto);
      return;
    }
    yield* this.iterateMessages(since, undefined, upto);
  }

  /**
   * Every message newer than `since`, and no newer than `upto` when given, across society
   * channels, project channels, and threads, read from their files folder by folder.
   */
  private async *iterateMessages(
    since: Ulid | null,
    project?: Name,
    upto?: Ulid,
  ): AsyncGenerator<Message> {
    if (project === undefined) {
      for (const channel of await listDirs(this.paths.societyChannels())) {
        yield* await this.readMessageFiles(this.paths.societyChannel(channel), since, upto);
      }
      yield* this.threadMessagesIn(this.paths.societyThreads(), since, upto);
    }
    const projects = project === undefined ? await listDirs(this.paths.projects()) : [project];
    for (const slug of projects) {
      for (const channel of await listDirs(this.paths.projectChannels(slug))) {
        yield* await this.readMessageFiles(this.paths.projectChannel(slug, channel), since, upto);
      }
      yield* this.threadMessagesIn(this.paths.threads(slug), since, upto);
    }
  }

  /** Every folder that holds messages: each channel's and each thread's, in the society and every project. */
  private async *messageDirs(): AsyncGenerator<string> {
    for (const channel of await listDirs(this.paths.societyChannels())) {
      yield this.paths.societyChannel(channel);
    }
    for (const id of await listDirs(this.paths.societyThreads())) {
      yield this.paths.threadMessages(this.paths.societyThreads(), id);
    }
    for (const slug of await listDirs(this.paths.projects())) {
      for (const channel of await listDirs(this.paths.projectChannels(slug))) {
        yield this.paths.projectChannel(slug, channel);
      }
      for (const id of await listDirs(this.paths.threads(slug))) {
        yield this.paths.threadMessages(this.paths.threads(slug), id);
      }
    }
  }

  private async *threadMessagesIn(
    threads: string,
    since: Ulid | null,
    upto?: Ulid,
  ): AsyncGenerator<Message> {
    for (const id of await listDirs(threads)) {
      yield* await this.readMessageFiles(this.paths.threadMessages(threads, id), since, upto);
    }
  }
}
