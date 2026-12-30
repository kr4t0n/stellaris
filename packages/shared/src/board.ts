import { z } from "zod";
import {
  channelRef,
  ChannelRefSchema,
  IdempotencyKeySchema,
  IsoDateTimeSchema,
  NameSchema,
  UlidSchema,
  type Name,
} from "./ids.js";
import { DEFAULT_TIME_ZONE, TimeZoneSchema } from "./crons.js";
import { CliQuotaSchema, limitHold, quotaPool, type LimitHold } from "./quota.js";
import {
  CharterTriggerSchema,
  RoleCharterSchema,
  USER_ROLE,
  VerbNameSchema,
  type RoleCharter,
} from "./roles.js";

/**
 * The society channel the user's asks open their threads on, which the front desk follows. It
 * keeps their closing summaries out of general, which every citizen reads.
 */
export const ASK_CHANNEL = "asks";
export const SOCIETY_CHANNELS = ["general", "governance", ASK_CHANNEL] as const;
export const PROJECT_DEFAULT_CHANNELS = ["general"] as const;

/**
 * Whether the board itself uses a channel, so it is never archived: a place's general takes the
 * board's notices and a project's tasks by default, governance holds proposals, asks the user's asks.
 */
export function isBoardChannel(project: string | null, name: string): boolean {
  const used: readonly string[] = project === null ? SOCIETY_CHANNELS : PROJECT_DEFAULT_CHANNELS;
  return used.includes(name);
}

/**
 * How old a top-level post in a project's channel must be before it counts toward the heartbeat of
 * a reader it does not ask (see `unreadByConversation`): a day, by default. A society sets its own
 * as the scheduler's `channelPostWaitMs`, and 0 counts every post at once.
 */
export const CHANNEL_POST_WAIT_MS = 24 * 3_600_000;

const DURATION_UNITS = [
  { ms: 86_400_000, one: "a day", many: "days" },
  { ms: 3_600_000, one: "an hour", many: "hours" },
  { ms: 60_000, one: "a minute", many: "minutes" },
  { ms: 1_000, one: "a second", many: "seconds" },
  { ms: 1, one: "a millisecond", many: "milliseconds" },
] as const;

/**
 * A positive whole number of milliseconds in words, exactly, in the largest unit that divides it:
 * `a day`, `36 hours`, `90 minutes`. What a citizen is told of a timing is the timing itself.
 */
export function durationInWords(ms: number): string {
  const unit = DURATION_UNITS.find((each) => ms % each.ms === 0) ?? DURATION_UNITS[4];
  const count = ms / unit.ms;
  return count === 1 ? unit.one : `${count} ${unit.many}`;
}

/**
 * The scope of a turn that belongs to no project. Dispatches, sessions, and turn records use it in
 * place of a project slug, and the runner uses the agent's home as the working directory. No
 * project may take the name.
 */
export const SOCIETY_SCOPE = "society";

/**
 * Where a citizen takes a turn for something in `project`, or in a society channel when it is
 * null: where it was asked, so that project when the citizen belongs to it, and otherwise the
 * society scope, outside any project, with a context of its own. The scheduler wakes by it and the
 * board files the digest by it, so a turn reads what it was woken for and nothing another turn of
 * the same citizen, in another scope, will read.
 */
export function wakeScope(
  member: { readonly memberships: readonly string[] },
  project: string | null,
): string {
  return project !== null && member.memberships.includes(project) ? project : SOCIETY_SCOPE;
}

export const CliKindSchema = z.enum(["claude", "codex", "antigravity", "grok"]);
export type CliKind = z.infer<typeof CliKindSchema>;

/** A channel whose workstream is done: its history stays readable, and nothing more is posted there. */
export const ArchivedChannelSchema = z.object({
  name: NameSchema,
  at: IsoDateTimeSchema,
  by: NameSchema,
  reason: z.string().min(1),
});
export type ArchivedChannel = z.infer<typeof ArchivedChannelSchema>;

export const SocietySchema = z.object({
  name: z.string().min(1),
  version: z.literal(1),
  createdAt: IsoDateTimeSchema,
  /** The channels that take posts; an archived one moves to `archivedChannels`. */
  channels: z.array(NameSchema),
  archivedChannels: z.array(ArchivedChannelSchema).default([]),
  /** The time zone crons are read in when they name none, and every prompt tells the time in; the user's to set. */
  timezone: TimeZoneSchema.default(DEFAULT_TIME_ZONE),
});
export type Society = z.infer<typeof SocietySchema>;

/**
 * What the board does when a task's last stage completes: nothing, land the task's branch on the
 * default branch itself, or merge the task's pull request on GitHub.
 */
export const CompletionEffectSchema = z.enum(["none", "merge", "ghpr"]);
export type CompletionEffect = z.infer<typeof CompletionEffectSchema>;

/** A repository on GitHub, as its owner and name. */
export interface GitHubRepository {
  readonly owner: string;
  readonly name: string;
}

const GITHUB_REMOTE = [
  /^https:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/,
  /^git@github\.com:([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?$/,
  /^ssh:\/\/git@github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/,
];

/** The GitHub repository a project's remote names, or null for a remote elsewhere or none. */
export function githubRepository(remote: string | null): GitHubRepository | null {
  for (const pattern of GITHUB_REMOTE) {
    const match = remote === null ? null : pattern.exec(remote);
    if (match?.[1] !== undefined && match[2] !== undefined) {
      return { owner: match[1], name: match[2] };
    }
  }
  return null;
}

const PULL_REQUEST_URL =
  /^https:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)\/pull\/([1-9]\d*)\/?$/;

/** A pull request's address on GitHub, `https://github.com/<owner>/<name>/pull/<number>`. */
export const PullRequestUrlSchema = z
  .string()
  .trim()
  .regex(
    PULL_REQUEST_URL,
    "a pull request's address, https://github.com/<owner>/<repo>/pull/<number>",
  );

/** The repository and number a pull request's address names, or null for anything else. */
export function parsePullRequestUrl(
  url: string,
): (GitHubRepository & { readonly number: number }) | null {
  const match = PULL_REQUEST_URL.exec(url.trim());
  return match?.[1] === undefined || match[2] === undefined || match[3] === undefined
    ? null
    : { owner: match[1], name: match[2], number: Number(match[3]) };
}

/** Whether two names of one GitHub repository agree; GitHub compares them without case. */
export function sameRepository(a: GitHubRepository, b: GitHubRepository): boolean {
  return (
    a.owner.toLowerCase() === b.owner.toLowerCase() && a.name.toLowerCase() === b.name.toLowerCase()
  );
}

/** A merge commit's subject: one line. */
export const MergeSubjectSchema = z
  .string()
  .trim()
  .min(1)
  .max(300)
  .regex(/^[^\n]+$/, "a merge commit's subject is one line");

/**
 * A `ghpr` task's pull request, linked by whoever opened it, and the merge commit's subject and
 * body the board merges it with, the pull request's title and no body when left out.
 */
export const PullRequestLinkSchema = z.object({
  url: PullRequestUrlSchema,
  number: z.number().int().positive(),
  subject: MergeSubjectSchema.optional(),
  body: z.string().max(20_000).optional(),
  linkedBy: NameSchema,
  linkedAt: IsoDateTimeSchema,
  /**
   * Once its `ghpr` task was abandoned, how the board's closing of it on GitHub went: `ok` false
   * leaves it open, for the reason `detail` gives.
   */
  closed: z.object({ at: IsoDateTimeSchema, ok: z.boolean(), detail: z.string() }).optional(),
});
export type PullRequestLink = z.infer<typeof PullRequestLinkSchema>;

/**
 * A project's default branch, the one its tasks start from and land on: a git branch name outside
 * `task/` and `agent/`, where the board keeps its own branches.
 */
export const DefaultBranchSchema = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/, "a branch name is letters, digits, and . _ / -")
  .refine(
    (branch) =>
      !branch.includes("..") &&
      !branch.includes("//") &&
      !branch.endsWith("/") &&
      !branch.endsWith(".") &&
      !branch.endsWith(".lock"),
    "not a branch name git takes",
  )
  .refine(
    (branch) => !branch.startsWith("task/") && !branch.startsWith("agent/"),
    "task/ and agent/ hold the board's own branches",
  );

export const StageIdSchema = z.string().regex(/^s[1-9][0-9]*$/, "expected a stage id such as s1");
export type StageId = z.infer<typeof StageIdSchema>;

const stageFields = {
  name: z.string().trim().min(1).max(120),
  role: NameSchema.optional(),
  agent: NameSchema.optional(),
  gate: z.boolean().default(false),
};

function oneAssignee(stage: { role?: string | undefined; agent?: string | undefined }): boolean {
  return stage.role === undefined || stage.agent === undefined;
}

const ONE_ASSIGNEE = { message: "a stage names a role or an agent, not both" };

/** A stage as a plan is written: a name, at most one assignee, and an optional gate. */
export const PlanStageSchema = z.object(stageFields).refine(oneAssignee, ONE_ASSIGNEE);
export type PlanStageInput = z.input<typeof PlanStageSchema>;
export type PlanStage = z.output<typeof PlanStageSchema>;

/** A stage passed to `plan_task`: with the id of a stage to keep, or without one for a new stage. */
export const PlanEditStageSchema = z
  .object({ id: StageIdSchema.optional(), ...stageFields })
  .refine(oneAssignee, ONE_ASSIGNEE);
export type PlanEditStage = z.output<typeof PlanEditStageSchema>;

export const PlanSchema = z.array(PlanStageSchema);
export const PlanEditSchema = z.array(PlanEditStageSchema);

export const ProjectSchema = z.object({
  slug: NameSchema,
  name: z.string().min(1),
  repo: z.string().nullable(),
  defaultBranch: z.string().min(1),
  /** The channels that take posts; an archived one moves to `archivedChannels`. */
  channels: z.array(NameSchema),
  archivedChannels: z.array(ArchivedChannelSchema).default([]),
  members: z.array(NameSchema),
  approvers: z.array(NameSchema),
  requiredCapabilities: z.array(z.string()),
  createdAt: IsoDateTimeSchema,
  onDone: CompletionEffectSchema.default("none"),
  /** The runner the project lives on, which holds its repository; set on the project's first turn. */
  runner: NameSchema.optional(),
  /** Set once the project is archived: nobody belongs to it, and nothing more is posted, filed, or joined there. */
  archived: z
    .object({ at: IsoDateTimeSchema, by: NameSchema, reason: z.string().min(1) })
    .optional(),
});
export type Project = z.infer<typeof ProjectSchema>;

/**
 * What a task verb did, on the post it made of its note in the task's thread: the stage it acted
 * at, and where the task went, the next stage or the one it was sent back to, or null once it left
 * its plan. `landed` and `reopened` are the board's, for a completion effect that ran or failed.
 */
export const TaskStepSchema = z.object({
  action: z.enum(["advanced", "returned", "abandoned", "landed", "reopened"]),
  stage: StageIdSchema,
  to: StageIdSchema.nullable(),
});
export type TaskStep = z.infer<typeof TaskStepSchema>;

/** The decision on a proposal, on the post the deciding verb made in the proposal's thread. */
export const ProposalStepSchema = z.object({ action: z.enum(["approved", "rejected"]) });
export type ProposalStep = z.infer<typeof ProposalStepSchema>;

/** What a verb recorded on the post it made in its subject's thread. */
export const MessageStepSchema = z.union([TaskStepSchema, ProposalStepSchema]);
export type MessageStep = z.infer<typeof MessageStepSchema>;

/** Whether a step is a task's, which names the stages it moved between. */
export function isTaskStep(step: MessageStep): step is TaskStep {
  return "stage" in step;
}

/**
 * A knowledge topic written, written again, or removed, of a project or, with null, of the society.
 * Its post asks nothing of anyone, so it counts toward no heartbeat and is read at the next turn.
 */
export const KnowledgeNoticeSchema = z.object({
  kind: z.literal("knowledge"),
  action: z.enum(["written", "updated", "removed"]),
  topic: NameSchema,
  project: NameSchema.nullable(),
});
export type KnowledgeNotice = z.infer<typeof KnowledgeNoticeSchema>;

/**
 * What a verb recorded on the post it made about its work outside any thread, which the interface
 * draws as a notice rather than as talk. Each kind says whether its post counts toward a
 * heartbeat. One member per kind.
 */
export const MessageNoticeSchema = z.discriminatedUnion("kind", [KnowledgeNoticeSchema]);
export type MessageNotice = z.infer<typeof MessageNoticeSchema>;

/** Message frontmatter. The author is stamped by the board, never supplied by the caller. */
export const MessageFrontmatterSchema = z.object({
  id: UlidSchema,
  author: NameSchema,
  channel: ChannelRefSchema,
  thread: UlidSchema.optional(),
  /** On a summary post, the task whose thread it closed. Written by older builds; see `closes`. */
  task: UlidSchema.optional(),
  /** On a summary post, the thread it closed. */
  closes: UlidSchema.optional(),
  /** On a post a task verb made in the task's thread, or a decision in a proposal's: the step it recorded. */
  step: MessageStepSchema.optional(),
  /** On a post a verb made about its work, such as a knowledge topic's note: what it records. */
  notice: MessageNoticeSchema.optional(),
  /** The key its author sent it with, which a post sent again with the same key is answered by. */
  idempotencyKey: IdempotencyKeySchema.optional(),
  ts: IsoDateTimeSchema,
  mentions: z.array(NameSchema),
});
export type MessageFrontmatter = z.infer<typeof MessageFrontmatterSchema>;
export interface Message extends MessageFrontmatter {
  readonly body: string;
}

/** Where a message is and who wrote it, for text that names it by its id. */
export const MessageRefSchema = MessageFrontmatterSchema.pick({
  id: true,
  author: true,
  channel: true,
  thread: true,
  ts: true,
});
export type MessageRef = z.infer<typeof MessageRefSchema>;

/** The most message ids one lookup takes. */
export const MESSAGE_LOOKUP_LIMIT = 50;

/**
 * `open`: the current stage waits for a holder. `claimed`: a member holds it. The stages between
 * open and done are the task's plan; which one is current is recorded beside the status.
 */
export const TaskStatusSchema = z.enum(["open", "claimed", "done", "abandoned"]);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const ThreadStateSchema = z.enum(["open", "closed"]);
export type ThreadState = z.infer<typeof ThreadStateSchema>;

/** What a thread is about. A thread with a subject takes the subject's id and ends with it. */
export const ThreadSubjectSchema = z.object({
  kind: z.enum(["task", "proposal"]),
  id: UlidSchema,
});
export type ThreadSubject = z.infer<typeof ThreadSubjectSchema>;

/**
 * A conversation hanging off a channel. Its messages carry the channel but reach only its
 * participants; closing it posts a summary to the channel, which the record's body keeps.
 */
export const ThreadFrontmatterSchema = z.object({
  id: UlidSchema,
  channel: ChannelRefSchema,
  title: z.string().min(1).max(200),
  subject: ThreadSubjectSchema.optional(),
  state: ThreadStateSchema,
  openedBy: NameSchema,
  openedAt: IsoDateTimeSchema,
  /** The key its opener sent, which an open sent again with the same key is answered by. */
  idempotencyKey: IdempotencyKeySchema.optional(),
  closedBy: NameSchema.optional(),
  closedAt: IsoDateTimeSchema.optional(),
});
export type ThreadFrontmatter = z.infer<typeof ThreadFrontmatterSchema>;
export interface Thread extends ThreadFrontmatter {
  readonly body: string;
}

export const StageSchema = z.object({
  id: StageIdSchema,
  name: z.string().min(1),
  role: NameSchema.optional(),
  agent: NameSchema.optional(),
  gate: z.boolean().default(false),
  /** Everyone who has held the stage, oldest first. */
  holders: z.array(NameSchema).default([]),
  completedBy: NameSchema.optional(),
  completedAt: IsoDateTimeSchema.optional(),
});
export type Stage = z.infer<typeof StageSchema>;

/** A send-back: the stage the work came back from, who sent it, and when. */
export const TaskReturnSchema = z.object({
  from: StageIdSchema,
  by: NameSchema,
  at: IsoDateTimeSchema,
});
export type TaskReturn = z.infer<typeof TaskReturnSchema>;

export const TaskFrontmatterSchema = z.object({
  id: UlidSchema,
  project: NameSchema,
  /** The channel of the project the task is filed in, where its thread hangs. */
  channel: NameSchema.default("general"),
  title: z.string().min(1),
  status: TaskStatusSchema,
  createdBy: NameSchema,
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
  /** The holder of the current stage. */
  claimedBy: NameSchema.optional(),
  leaseExpiresAt: IsoDateTimeSchema.optional(),
  parentId: UlidSchema.optional(),
  blockedBy: z.array(UlidSchema),
  requiredCapabilities: z.array(z.string()),
  stages: z.array(StageSchema).min(1),
  stage: StageIdSchema,
  /** When the current stage last became current or lost its holder: the waiting clock. */
  stageSince: IsoDateTimeSchema,
  /** The highest stage number issued, so a removed stage's id is never reused. */
  stageSeq: z.number().int().positive(),
  onDone: CompletionEffectSchema.default("none"),
  /** The pull request a `ghpr` task lands through. */
  pullRequest: PullRequestLinkSchema.optional(),
  /** The last stage is complete and the completion effect is running. */
  completing: z.boolean().default(false),
  /** The latest send-back while its rework lasts: cleared once the task reaches that stage again. */
  returned: TaskReturnSchema.optional(),
});
export type TaskFrontmatter = z.infer<typeof TaskFrontmatterSchema>;
export interface Task extends TaskFrontmatter {
  readonly body: string;
}

export function stageIndex(task: TaskFrontmatter, id: StageId): number {
  return task.stages.findIndex((stage) => stage.id === id);
}

export function currentStage(task: TaskFrontmatter): Stage | undefined {
  return task.stages.find((stage) => stage.id === task.stage);
}

/**
 * Whether a member may hold the task's current stage: the named citizen, a member of the named
 * role, or anyone when neither is named; a gated stage excludes whoever held an earlier stage.
 * Project membership and the user's exemption are the board's to check.
 */
export function mayHoldStage(
  member: { name: string; role: string },
  task: TaskFrontmatter,
): boolean {
  const index = stageIndex(task, task.stage);
  const stage = task.stages[index];
  if (stage === undefined) {
    return false;
  }
  if (stage.agent !== undefined && stage.agent !== member.name) {
    return false;
  }
  if (stage.role !== undefined && stage.role !== member.role) {
    return false;
  }
  return !(stage.gate && task.stages.slice(0, index).some((s) => s.holders.includes(member.name)));
}

/** A model as a CLI takes it: an alias such as `opus`, or a full id such as `gpt-6-astra`. */
export const ModelNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .regex(/^[\w.:/[\]-]+$/, "a model name is one word of letters, digits, and . _ : / - [ ]");

/**
 * A reasoning effort as a CLI takes it, one lowercase word: Claude Code's `low` to `max`, or
 * whatever levels Codex lists for a model. The board names no level of its own.
 */
export const EffortSchema = z
  .string()
  .trim()
  .min(1)
  .max(32)
  .regex(/^[a-z][a-z0-9_-]*$/, "an effort is one lowercase word, such as high");

/** An effort level a model supports, as the CLI's own listing describes it. */
export const EffortOptionSchema = z.object({
  id: EffortSchema,
  description: z.string().default(""),
});
export type EffortOption = z.infer<typeof EffortOptionSchema>;

/**
 * A model a CLI offers, as its own listing describes it; `isDefault` marks the one it runs unset.
 * `efforts` lists the reasoning efforts it supports, empty when it takes none or the CLI did not
 * say, and `defaultEffort` the one it runs when none is set.
 */
export const ModelOptionSchema = z.object({
  id: ModelNameSchema,
  name: z.string(),
  description: z.string().default(""),
  isDefault: z.boolean().default(false),
  efforts: z.array(EffortOptionSchema).default([]),
  defaultEffort: EffortSchema.optional(),
});
export type ModelOption = z.infer<typeof ModelOptionSchema>;

/** A CLI's models as one runner's install of it lists them, and which runner that was. */
export const RunnerModelsSchema = z.object({
  runner: NameSchema,
  cli: CliKindSchema,
  models: z.array(ModelOptionSchema),
});
export type RunnerModels = z.infer<typeof RunnerModelsSchema>;

export const AgentStatusSchema = z.enum(["active", "retired"]);
export type AgentStatus = z.infer<typeof AgentStatusSchema>;

export const AgentSchema = z.object({
  name: NameSchema,
  role: NameSchema,
  cli: CliKindSchema.nullable(),
  model: z.string().optional(),
  /** The reasoning effort set for the agent's turns; the model's own default applies otherwise. */
  effort: z.string().optional(),
  /** The runner preferred for the agent's turns where nothing else decides; any runner with its CLI otherwise. */
  homeRunner: NameSchema.optional(),
  memberships: z.array(NameSchema),
  subscriptions: z.array(ChannelRefSchema),
  status: AgentStatusSchema,
  createdAt: IsoDateTimeSchema,
  tokenHash: z.string().min(1),
  retiredAt: IsoDateTimeSchema.optional(),
  retiredReason: z.string().optional(),
});
export type Agent = z.infer<typeof AgentSchema>;

/**
 * The roster entry the board projects for every citizen, what dispatch reads: identity, reach
 * (memberships and subscriptions), and availability (claims, tasks done, the last turn).
 * The body of the file is the citizen's own profile. Never the token hash.
 */
export const MemberSchema = z.object({
  name: NameSchema,
  role: NameSchema,
  cli: CliKindSchema.nullable(),
  homeRunner: NameSchema.optional(),
  status: AgentStatusSchema,
  resident: z.boolean().default(false),
  /** The model configured on the record, if any; the CLI's own default applies otherwise. */
  model: z.string().optional(),
  /** The model the CLI reported on the citizen's last turn. */
  lastModel: z.string().optional(),
  /** The reasoning effort configured on the record, if any; the model's own default applies otherwise. */
  effort: z.string().optional(),
  /** The citizen's own skills, by name. */
  skills: z.array(NameSchema).default([]),
  memberships: z.array(NameSchema),
  subscriptions: z.array(ChannelRefSchema),
  claimsHeld: z.number().int().nonnegative().default(0),
  tasksDone: z.number().int().nonnegative().default(0),
  lastTurnAt: IsoDateTimeSchema.optional(),
  lastTurnOutcome: z.string().optional(),
  createdAt: IsoDateTimeSchema,
  retiredAt: IsoDateTimeSchema.optional(),
});
export type MemberFrontmatter = z.infer<typeof MemberSchema>;
export interface Member extends MemberFrontmatter {
  readonly profile: string;
}

export const RunnerOsSchema = z.enum(["linux", "windows", "darwin"]);

/**
 * The two halves of the git identity a commit carries. A citizen's own commits carry its runner's
 * account's, and git refuses one without a name and makes an address up without an email.
 */
export const GitIdentityPartSchema = z.enum(["name", "email"]);
export type GitIdentityPart = z.infer<typeof GitIdentityPartSchema>;

/**
 * What a CLI a runner offers lacks there to run a turn, as the runner last found it: its
 * program on the runner's `PATH` (`missing`), or a sign-in (`signed_out`). Its turns there fail
 * until it has it; the runner offers it all the same.
 */
export const CliGapSchema = z.enum(["missing", "signed_out"]);
export type CliGap = z.infer<typeof CliGapSchema>;

/** Each offered CLI's gap, for the CLIs that have one; a CLI the runner could not check is left out. */
export const CliGapsSchema = z.partialRecord(CliKindSchema, CliGapSchema);
export type CliGaps = z.infer<typeof CliGapsSchema>;

/** When the user paused a runner, or one CLI on it, and who that was. */
export const RunnerPauseSchema = z.object({ at: IsoDateTimeSchema, by: NameSchema });
export type RunnerPause = z.infer<typeof RunnerPauseSchema>;

/**
 * How far a runner's sync of its board copy has come: `starting` until it first reports, `copying`
 * the whole projection in one stream when it has no copy yet, `listing` the server's files and
 * `fetching` those that differ when it has one, then `done`.
 */
export const RunnerSyncPhaseSchema = z.enum(["starting", "copying", "listing", "fetching", "done"]);
export type RunnerSyncPhase = z.infer<typeof RunnerSyncPhaseSchema>;

/** What a runner reports of its board sync as it goes, the server stamping the times. */
export const RunnerSyncProgressSchema = z.object({
  phase: RunnerSyncPhaseSchema,
  /** Files written of the total, which is null until the runner knows it. */
  files: z.number().int().nonnegative(),
  totalFiles: z.number().int().nonnegative().nullable(),
  bytes: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative().nullable(),
  /** The try under way, or the one that failed and will be made again. */
  attempt: z.number().int().positive(),
  /** Why the last try failed, while the runner waits to try again. */
  error: z.string().max(1000).optional(),
});
export type RunnerSyncProgress = z.infer<typeof RunnerSyncProgressSchema>;

/** A runner's board sync as its record keeps it, from the hello that started it. */
export const RunnerSyncSchema = RunnerSyncProgressSchema.extend({
  startedAt: IsoDateTimeSchema,
  /** When the runner last reported. */
  updatedAt: IsoDateTimeSchema,
  /** When the runner tries again, after a failure. */
  nextTryAt: IsoDateTimeSchema.optional(),
  finishedAt: IsoDateTimeSchema.optional(),
});
export type RunnerSync = z.infer<typeof RunnerSyncSchema>;

export const RunnerSchema = z.object({
  name: NameSchema,
  os: RunnerOsSchema,
  clis: z.array(CliKindSchema),
  capabilities: z.array(z.string()),
  /** The release the runner reported when it last registered; absent until it has. */
  version: z.string().optional(),
  /**
   * What the runner's account lacked of a git identity when it last registered, empty when it had
   * both; absent while the runner has not said, as one from before runners checked never does.
   */
  gitIdentityMissing: z.array(GitIdentityPartSchema).optional(),
  /**
   * What the CLIs it offers lacked there when it last registered, empty when none lacked anything;
   * absent while the runner has not said, as one from before runners checked never does.
   */
  cliGaps: CliGapsSchema.optional(),
  status: z.enum(["connected", "disconnected"]),
  lastSeen: IsoDateTimeSchema.optional(),
  /**
   * Each CLI's plan quota as its login on this runner last reported it, from a turn's stream or a
   * read; absent until one has.
   */
  quotas: z.partialRecord(CliKindSchema, CliQuotaSchema).optional(),
  /** The user's pause of the whole runner: no turn starts on it until the user resumes it. */
  paused: RunnerPauseSchema.optional(),
  /**
   * The user's pauses of single CLIs on the runner, each apart from the runner's own: no turn of
   * that CLI starts on it until the user resumes it.
   */
  pausedClis: z.partialRecord(CliKindSchema, RunnerPauseSchema).optional(),
  /**
   * The sync of the runner's board copy since it last connected: no turn starts on it until the
   * sync is done. Absent for a runner from before connecting synced, which is never held for it.
   */
  sync: RunnerSyncSchema.optional(),
});
export type Runner = z.infer<typeof RunnerSchema>;

/** A count with its thousands grouped, the same in every locale. */
function grouped(count: number): string {
  return String(count).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/**
 * How many files a runner's sync has written, of how many once it knows, as "6,200 / 15,152
 * files"; null while it has not started writing or counting.
 */
export function syncedFiles(sync: RunnerSyncProgress): string | null {
  if (sync.phase === "starting" || (sync.phase === "listing" && sync.files === 0)) {
    return null;
  }
  return sync.totalFiles === null
    ? `${grouped(sync.files)} files`
    : `${grouped(sync.files)} / ${grouped(sync.totalFiles)} files`;
}

/**
 * The sync that holds a connected runner's turns until its board copy is up to date, or undefined
 * when none does: none started, it is done, or the runner is away, which holds nothing.
 */
export function runnerSyncing(runner: Runner): RunnerSync | undefined {
  return runner.status === "connected" && runner.sync !== undefined && runner.sync.phase !== "done"
    ? runner.sync
    : undefined;
}

/**
 * A rename's answer: the runner under its new name, and the projects living on it, the citizens
 * pinned to it, and the count of conversations' session records that it rewrote to name it.
 */
export const RunnerRenamedSchema = z.object({
  runner: RunnerSchema,
  projects: z.array(NameSchema),
  agents: z.array(NameSchema),
  sessions: z.number().int().min(0),
});
export type RunnerRenamed = z.infer<typeof RunnerRenamedSchema>;

/**
 * A removal's answer: the runner's name, and what named it that the removal cleared: the archived
 * projects that had lived on it, the citizens pinned to it, and the count of conversations' session
 * records begun there.
 */
export const RunnerRemovedSchema = z.object({
  name: NameSchema,
  projects: z.array(NameSchema),
  agents: z.array(NameSchema),
  sessions: z.number().int().min(0),
});
export type RunnerRemoved = z.infer<typeof RunnerRemovedSchema>;

/**
 * The user's pause that holds `cli`'s turns on a runner, the whole runner's first, or undefined
 * when they may start there.
 */
export function runnerPause(runner: Runner, cli: CliKind): RunnerPause | undefined {
  return runner.paused ?? runner.pausedClis?.[cli];
}

/**
 * The limit that holds `cli`'s turns on a runner until it lifts by itself, as its quota there
 * reads now (`limitHold`), or null when none does: the login's, and with `pool` (`quotaPool`) that
 * pool's own as well.
 */
export function runnerLimitHold(
  runner: Runner,
  cli: CliKind,
  now: Date,
  pool: string | null = null,
): LimitHold | null {
  const quota = runner.quotas?.[cli];
  return quota === undefined ? null : limitHold(quota, now, pool);
}

/** What of a citizen decides which of a runner's holds keep its turns: its CLI, and its model's pool. */
export interface CitizenCli {
  readonly cli: CliKind | null;
  readonly model?: string | undefined;
}

/**
 * Whether a citizen's turns in a place would wait: the runner they would run on, the project's for
 * a project's turns and the citizen's home runner for its society scope's, paused by the user as a
 * whole or for the citizen's CLI, holding that CLI's turns for its limit until it lifts, or the
 * limit of the pool the citizen's model draws from (`quotaPool`), or syncing its board copy as it
 * connects (`runnerSyncing`). Neither placed yet holds nothing.
 */
export function heldOn(
  runners: readonly Runner[],
  runner: Name | undefined,
  citizen: CitizenCli,
  now: Date,
): boolean {
  const { cli } = citizen;
  if (runner === undefined || cli === null) {
    return false;
  }
  const record = runners.find((each) => each.name === runner);
  return (
    record !== undefined &&
    (runnerPause(record, cli) !== undefined ||
      runnerLimitHold(record, cli, now, quotaPool(cli, citizen.model)) !== null ||
      runnerSyncing(record) !== undefined)
  );
}

export const ProposalKindSchema = z.enum([
  "role",
  "member",
  "channel",
  "reallocation",
  "retirement",
  "skill",
  "archive",
]);
export type ProposalKind = z.infer<typeof ProposalKindSchema>;

export const ProposalStatusSchema = z.enum([
  "proposed",
  "approved",
  "rejected",
  "provisioned",
  "retired",
]);
export type ProposalStatus = z.infer<typeof ProposalStatusSchema>;

/** A member proposal: the role, the CLI and model, the home runner, seed instructions, and subscriptions. */
export const MemberProposalSchema = z.object({
  name: NameSchema,
  role: NameSchema,
  cli: CliKindSchema,
  model: z.string().optional(),
  homeRunner: NameSchema.optional(),
  memberships: z.array(NameSchema).default([]),
  subscriptions: z.array(ChannelRefSchema).default([]),
  seedInstructions: z.string().optional(),
});
export type MemberProposal = z.infer<typeof MemberProposalSchema>;
export const ChannelProposalSchema = z.object({
  project: NameSchema.nullable().default(null),
  name: NameSchema,
  purpose: z.string().min(1),
});
export type ChannelProposal = z.infer<typeof ChannelProposalSchema>;
/**
 * What a reallocation changes in a role: each field given is the role's new value, `verbs` and
 * `wakeTriggers` as whole lists, and every field left out stays as it is.
 */
export const RoleChangesSchema = z
  .strictObject({
    maxReplicas: z.number().int().min(1).optional(),
    backlogThreshold: z.number().positive().optional(),
    wakeTriggers: z.array(CharterTriggerSchema).optional(),
    verbs: z.array(VerbNameSchema).optional(),
  })
  .refine((changes) => Object.values(changes).some((value) => value !== undefined), {
    message:
      "a reallocation changes at least one of maxReplicas, backlogThreshold, wakeTriggers, verbs",
  });
export type RoleChanges = z.infer<typeof RoleChangesSchema>;

/** A reallocation: changes to an existing role's capacity, wakes, or verbs, and why. */
export const ReallocationProposalSchema = z.object({
  role: NameSchema,
  changes: RoleChangesSchema,
  description: z.string().min(1),
});
export type ReallocationProposal = z.infer<typeof ReallocationProposalSchema>;

/** The role's charter with a reallocation's changes applied. */
export function applyRoleChanges(role: RoleCharter, changes: RoleChanges): RoleCharter {
  return {
    ...role,
    ...(changes.maxReplicas === undefined ? {} : { maxReplicas: changes.maxReplicas }),
    ...(changes.backlogThreshold === undefined
      ? {}
      : { backlogThreshold: changes.backlogThreshold }),
    ...(changes.wakeTriggers === undefined ? {} : { wakeTriggers: [...changes.wakeTriggers] }),
    ...(changes.verbs === undefined ? {} : { verbs: [...changes.verbs] }),
  };
}

function listedOrNone(values: readonly string[]): string {
  return values.length === 0 ? "none" : values.join(", ");
}

/**
 * What a reallocation would change in the role as it is, one line per field that differs, such as
 * `maxReplicas 1 → 3` or `verbs +remove_knowledge −search`; empty when it changes nothing.
 */
export function roleChangeLines(role: RoleCharter, changes: RoleChanges): string[] {
  const lines: string[] = [];
  if (changes.maxReplicas !== undefined && changes.maxReplicas !== role.maxReplicas) {
    lines.push(`maxReplicas ${role.maxReplicas} → ${changes.maxReplicas}`);
  }
  if (
    changes.backlogThreshold !== undefined &&
    changes.backlogThreshold !== role.backlogThreshold
  ) {
    lines.push(`backlogThreshold ${role.backlogThreshold} → ${changes.backlogThreshold}`);
  }
  const wakes = changes.wakeTriggers;
  if (
    wakes !== undefined &&
    (wakes.length !== role.wakeTriggers.length ||
      wakes.some((trigger) => !role.wakeTriggers.includes(trigger)))
  ) {
    lines.push(`wakeTriggers ${listedOrNone(role.wakeTriggers)} → ${listedOrNone(wakes)}`);
  }
  if (changes.verbs !== undefined) {
    const next = changes.verbs;
    const added = next.filter((verb) => !role.verbs.includes(verb)).map((verb) => `+${verb}`);
    const removed = role.verbs.filter((verb) => !next.includes(verb)).map((verb) => `−${verb}`);
    if (added.length + removed.length > 0) {
      lines.push(`verbs ${[...added, ...removed].join(" ")}`);
    }
  }
  return lines;
}
export const RetirementProposalSchema = z.object({
  agent: NameSchema,
  reason: z.string().min(1),
});
export type RetirementProposal = z.infer<typeof RetirementProposalSchema>;
/** A project to archive once its work is finished or has moved to another project. */
export const ArchiveProposalSchema = z.object({
  project: NameSchema,
  reason: z.string().min(1),
});
export type ArchiveProposal = z.infer<typeof ArchiveProposalSchema>;

/**
 * A skill proposed for the society: the folder `skills/<name>/` in the proposer's home, SKILL.md and
 * every file beside it, which the board takes once the turn that proposed it has ended. Approval
 * publishes it under `society/skills/<name>/`.
 */
export const SkillProposalSchema = z.object({
  name: NameSchema,
  summary: z.string().min(1).max(200),
});
export type SkillProposal = z.infer<typeof SkillProposalSchema>;

/** Charter schema per proposal kind. */
export const ProposalCharterSchemas = {
  role: RoleCharterSchema,
  member: MemberProposalSchema,
  channel: ChannelProposalSchema,
  reallocation: ReallocationProposalSchema,
  retirement: RetirementProposalSchema,
  skill: SkillProposalSchema,
  archive: ArchiveProposalSchema,
} as const;

/** The roles that may decide a proposal of each kind. A proposer never decides its own. */
export const ROLE_KIND_APPROVERS: Readonly<Record<ProposalKind, readonly Name[]>> = {
  role: [USER_ROLE],
  member: [USER_ROLE],
  retirement: [USER_ROLE],
  archive: [USER_ROLE],
  channel: [USER_ROLE, "steward"],
  reallocation: [USER_ROLE, "steward"],
  skill: [USER_ROLE, "steward"],
};

/**
 * The fields of a reallocation only the user decides: verbs are tool grants, and a replica cap
 * lets the scheduler add members of the role by itself.
 */
export const USER_DECIDED_ROLE_CHANGES = ["verbs", "maxReplicas"] as const;

/**
 * The roles that may decide this proposal: its kind's, narrowed to the user for a reallocation
 * that changes any of `USER_DECIDED_ROLE_CHANGES`. A proposer never decides its own.
 */
export function proposalApprovers(
  kind: ProposalKind,
  charter: Record<string, unknown>,
): readonly Name[] {
  if (kind === "reallocation") {
    const parsed = ReallocationProposalSchema.safeParse(charter);
    if (
      parsed.success &&
      USER_DECIDED_ROLE_CHANGES.some((field) => parsed.data.changes[field] !== undefined)
    ) {
      return [USER_ROLE];
    }
  }
  return ROLE_KIND_APPROVERS[kind];
}

/** A reallocation's changes in a few words, without the role's current values. */
function describeRoleChanges(changes: RoleChanges): string {
  const parts: string[] = [];
  if (changes.maxReplicas !== undefined) {
    parts.push(`up to ${changes.maxReplicas} per project`);
  }
  if (changes.backlogThreshold !== undefined) {
    parts.push(`backlog threshold ${changes.backlogThreshold}`);
  }
  if (changes.wakeTriggers !== undefined) {
    parts.push(
      changes.wakeTriggers.length === 0
        ? "no ambient wakes"
        : `wakes on ${changes.wakeTriggers.join(", ")}`,
    );
  }
  if (changes.verbs !== undefined) {
    parts.push(`${changes.verbs.length} verbs`);
  }
  return parts.join(", ");
}

/**
 * One line for a proposal's charter, as the governance and decisions channels, its thread, and
 * the interface title it.
 */
export function describeCharter(kind: ProposalKind, charter: Record<string, unknown>): string {
  switch (kind) {
    case "member": {
      const parsed = MemberProposalSchema.safeParse(charter);
      if (!parsed.success) break;
      const { name, role, cli, memberships } = parsed.data;
      const where = memberships.length === 0 ? "" : ` for ${memberships.join(", ")}`;
      return `member ${name} as ${role} on ${cli}${where}`;
    }
    case "role": {
      const parsed = RoleCharterSchema.safeParse(charter);
      if (!parsed.success) break;
      const { name, verbs, maxReplicas } = parsed.data;
      return `role ${name} (${verbs.length} verbs, up to ${maxReplicas} per project)`;
    }
    case "channel": {
      const parsed = ChannelProposalSchema.safeParse(charter);
      if (!parsed.success) break;
      return `channel ${channelRef(parsed.data.project, parsed.data.name)}: ${parsed.data.purpose}`;
    }
    case "retirement": {
      const parsed = RetirementProposalSchema.safeParse(charter);
      if (!parsed.success) break;
      return `retirement of ${parsed.data.agent}: ${parsed.data.reason}`;
    }
    case "reallocation": {
      const parsed = ReallocationProposalSchema.safeParse(charter);
      if (!parsed.success) break;
      const { role, changes, description } = parsed.data;
      return `reallocation of role ${role} (${describeRoleChanges(changes)}): ${description}`;
    }
    case "skill": {
      const parsed = SkillProposalSchema.safeParse(charter);
      if (!parsed.success) break;
      return `skill ${parsed.data.name}: ${parsed.data.summary.trim().replace(/\.+$/, "")}`;
    }
    case "archive": {
      const parsed = ArchiveProposalSchema.safeParse(charter);
      if (!parsed.success) break;
      return `archive of project ${parsed.data.project}: ${parsed.data.reason}`;
    }
    default:
      break;
  }
  return `${kind} ${JSON.stringify(charter)}`;
}

/** A skill as projected: an agent's own under its home, or the society's under `society/skills/`. */
export const SkillSchema = z.object({
  name: NameSchema,
  summary: z.string().default(""),
  scope: z.enum(["own", "society"]),
  path: z.string().min(1),
});
export type Skill = z.infer<typeof SkillSchema>;

/** A skill taken out of the society's skills, by whom, when, and why. */
export const RemovedSkillSchema = z.object({
  name: NameSchema,
  reason: z.string().min(1),
  removedBy: NameSchema,
  removedAt: IsoDateTimeSchema,
});
export type RemovedSkill = z.infer<typeof RemovedSkillSchema>;

/**
 * A conflict copy in an agent's home: the agent's own version of a file, which a runner kept
 * beside the board's when two of its turns changed the same lines on different runners, until the
 * agent merges it into the file and deletes it.
 */
export const HomeConflictSchema = z.object({
  /** The copy, relative to the home. */
  path: z.string().min(1),
  /** The file beside it, whose version the board kept. */
  file: z.string().min(1),
  /** When the copy reached the board. */
  since: IsoDateTimeSchema,
});
export type HomeConflict = z.infer<typeof HomeConflictSchema>;

/** A runner's conflict copy, `<file>.conflict-<label>`, capturing the file it sits beside. */
const CONFLICT_COPY = /^(.+)\.conflict-[^/.]+$/;

/** The file a conflict copy sits beside, or null when the path is not a conflict copy. */
export function conflictCopyOf(copy: string): string | null {
  return CONFLICT_COPY.exec(copy)?.[1] ?? null;
}

/** A commit id in a home's repository, as git prints it in full. */
export const CommitIdSchema = z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/);

/** One file a change to a home touched. */
export const HomeFileChangeSchema = z.object({
  path: z.string().min(1),
  status: z.enum(["added", "modified", "deleted"]),
  /** Lines added and removed, or null for a binary file. */
  added: z.number().int().nonnegative().nullable(),
  removed: z.number().int().nonnegative().nullable(),
});
export type HomeFileChange = z.infer<typeof HomeFileChangeSchema>;

/**
 * One change in a home's history: what a turn left, what the board wrote, or a merge of two
 * runners' work that kept conflict copies, listing only those copies.
 */
export const HomeChangeSchema = z.object({
  commit: CommitIdSchema,
  at: IsoDateTimeSchema,
  kind: z.enum(["turn", "board", "merge"]),
  author: z.string(),
  /** The turn that made it, from the runner's commit message. */
  turnId: UlidSchema.optional(),
  subject: z.string(),
  files: z.array(HomeFileChangeSchema),
});
export type HomeChange = z.infer<typeof HomeChangeSchema>;

export const HomeHistorySchema = z.object({
  changes: z.array(HomeChangeSchema),
  /** Whether older commits remain past the ones read. */
  more: z.boolean(),
});
export type HomeHistory = z.infer<typeof HomeHistorySchema>;

/** One file of a change with its patch: the hunks, or null for a binary file. */
export const HomeFileDiffSchema = HomeFileChangeSchema.pick({ path: true, status: true }).extend({
  patch: z.string().nullable(),
  /** The patch was cut at its size limit. */
  truncated: z.boolean(),
});
export type HomeFileDiff = z.infer<typeof HomeFileDiffSchema>;

/**
 * A knowledge topic: a project's, or the society's when the project is null. `revision` counts its
 * writes, and a write names the revision it replaces, as a dashboard's update does.
 */
export const KnowledgeSchema = z.object({
  topic: NameSchema,
  project: NameSchema.nullable(),
  revision: z.number().int().min(0),
  updatedBy: NameSchema,
  updatedAt: IsoDateTimeSchema,
});
export type KnowledgeFrontmatter = z.infer<typeof KnowledgeSchema>;

/** A topic taken out of a scope's knowledge, by whom and when. */
export const RemovedKnowledgeSchema = z.object({
  topic: NameSchema,
  project: NameSchema.nullable(),
  removedBy: NameSchema,
  removedAt: IsoDateTimeSchema,
});
export type RemovedKnowledge = z.infer<typeof RemovedKnowledgeSchema>;
export interface Knowledge extends KnowledgeFrontmatter {
  readonly body: string;
}

/** The SHA-256, in hex, of a text's UTF-8 bytes as its file holds it below the frontmatter. */
const BodySha256Schema = z.string().regex(/^[0-9a-f]{64}$/);

/** What `write_knowledge` answers to edits: the topic's record with its text's hash, not its text. */
export const EditedKnowledgeSchema = KnowledgeSchema.extend({ bodySha256: BodySha256Schema });
export type EditedKnowledge = z.infer<typeof EditedKnowledgeSchema>;

/**
 * A project's dashboard, the status page its view shows. `revision` counts its updates, and an
 * update names the revision it replaces, so two turns never overwrite each other unseen.
 */
export const DashboardSchema = z.object({
  project: NameSchema,
  revision: z.number().int().min(0),
  /** Absent until someone updates the dashboard the project began with. */
  updatedBy: NameSchema.optional(),
  updatedAt: IsoDateTimeSchema.optional(),
  body: z.string(),
});
export type Dashboard = z.infer<typeof DashboardSchema>;

/** What `update_dashboard` answers to edits: the dashboard's record with its text's hash, not its text. */
export const EditedDashboardSchema = DashboardSchema.omit({ body: true }).extend({
  bodySha256: BodySha256Schema,
});
export type EditedDashboard = z.infer<typeof EditedDashboardSchema>;

/**
 * The conversation a proposal was filed from, which its decision wakes the proposer in: a thread's,
 * a channel's beside general, a project's channels' in the society scope, or none, the scope's home.
 */
export const ProposalOriginSchema = z.object({
  scope: NameSchema,
  thread: UlidSchema.optional(),
  channel: NameSchema.optional(),
  place: NameSchema.optional(),
});
export type ProposalOrigin = z.infer<typeof ProposalOriginSchema>;

/** The most files a society skill's folder may hold, since every runner mirrors every one. */
export const SKILL_FILES_LIMIT = 100;
/** The most bytes a society skill's folder may hold in all. */
export const SKILL_BYTES_LIMIT = 10 * 1024 * 1024;

/** One file of a proposed skill's folder, by its path within the folder. */
export const SkillFileSchema = z.object({
  path: z.string().min(1),
  size: z.number().int().nonnegative(),
  executable: z.boolean(),
});
export type SkillFile = z.infer<typeof SkillFileSchema>;

/**
 * A proposed skill's folder as the board took it from its proposer's home, into
 * `society/proposals/<id>/`, where its deciders read it and from where approval publishes it.
 */
export const SkillFilesSchema = z.object({
  /** The commit of the proposer's home the files came from. */
  commit: CommitIdSchema,
  takenAt: IsoDateTimeSchema,
  files: z.array(SkillFileSchema),
});
export type SkillFiles = z.infer<typeof SkillFilesSchema>;

/** A proposed skill's file with its text, as the proposal's view shows it; null for a binary file. */
export const SkillFileContentSchema = SkillFileSchema.extend({
  text: z.string().nullable(),
  /** The text was cut at its size limit. */
  truncated: z.boolean(),
});
export type SkillFileContent = z.infer<typeof SkillFileContentSchema>;

export const ProposalFrontmatterSchema = z.object({
  id: UlidSchema,
  kind: ProposalKindSchema,
  proposedBy: NameSchema,
  status: ProposalStatusSchema,
  createdAt: IsoDateTimeSchema,
  /** Absent for a proposal filed outside a turn, or before proposals recorded it. */
  filedFrom: ProposalOriginSchema.optional(),
  /** A skill proposal's folder, once taken; absent for one proposed as text alone. */
  skillFiles: SkillFilesSchema.optional(),
  decidedBy: NameSchema.optional(),
  decidedAt: IsoDateTimeSchema.optional(),
  reason: z.string().optional(),
  charter: z.record(z.string(), z.unknown()),
  /** What approval created, for kinds the board provisions: the agent, channel, role, or retirement. */
  provisionedAt: IsoDateTimeSchema.optional(),
  provision: z.record(z.string(), z.unknown()).optional(),
});
export type ProposalFrontmatter = z.infer<typeof ProposalFrontmatterSchema>;
export interface Proposal extends ProposalFrontmatter {
  readonly body: string;
}

export const DecisionSchema = z.object({
  id: UlidSchema,
  proposalId: UlidSchema,
  decidedBy: NameSchema,
  outcome: z.enum(["approved", "rejected"]),
  reason: z.string().optional(),
  ts: IsoDateTimeSchema,
});
export type Decision = z.infer<typeof DecisionSchema>;
