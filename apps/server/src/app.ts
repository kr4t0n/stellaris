import { BoardError, isBoardError, type Actor, type Board } from "@stellaris/board-core";
import { handleMcpRequest } from "@stellaris/board-mcp";
import {
  BranchPathSchema,
  ChannelRefSchema,
  CliKindSchema,
  EffortSchema,
  IMAGE_MEDIA_TYPES,
  ImageNameSchema,
  MESSAGE_LOOKUP_LIMIT,
  MetricsWindowSchema,
  ModelNameSchema,
  NameSchema,
  RoleCharterSchema,
  TimeZoneSchema,
  UlidSchema,
  USER_ROLE,
  VerbNameSchema,
  WakeRequestSchema,
  type LiveTurnEvent,
} from "@stellaris/shared";
import {
  MoveSourceAwayError,
  RunnerAwayError,
  RunnerProtocolError,
  type RunnerHub,
} from "@stellaris/turn-host";
import { Hono, type Context } from "hono";
import { compress } from "hono/compress";
import { streamSSE } from "hono/streaming";
import { z, ZodError } from "zod";
import { API_BODY_LIMIT_BYTES, IMAGE_BODY_LIMIT_BYTES, limitBody } from "./body-limit.js";
import { compressJson } from "./compression.js";
import type { EnrollmentDesk } from "./enrollment.js";
import {
  appleAppSiteAssociation,
  githubAuthRoutes,
  type GithubAuthOptions,
} from "./github-auth.js";
import { jsonBody } from "./json-body.js";
import { ENROLL_LIMIT, RateLimiter, rateLimit, SIGN_IN_LIMIT } from "./rate-limit.js";
import type { ModelSource } from "./models.js";
import type { QuotaSource } from "./quotas.js";
import { runnerRoutes } from "./runner-routes.js";
import { spaHandler } from "./static.js";
import type { TurnHub } from "./turn-hub.js";

/** What the API shows of the scheduler and the runners. The Scheduler class satisfies the first two. */
export interface SchedulerView {
  readonly pendingPairs: string[];
  readonly runningPairs: string[];
  /** Conversations with a warm session on a connected runner. */
  readonly residentPairs?: string[] | undefined;
  /** Keys of the operations conditions holding right now. */
  readonly activeSignals?: string[] | undefined;
}

export interface AppDependencies {
  readonly board: Board;
  readonly version: string;
  readonly turns?: TurnHub | undefined;
  readonly scheduler?: SchedulerView | undefined;
  /** The models each CLI offers, for choosing a citizen's model. */
  readonly models?: ModelSource | undefined;
  /** Each runner's CLI quotas, read without a turn when the user refreshes them. */
  readonly quotas?: QuotaSource | undefined;
  /** The runners' way in: the runner protocol is served under `/runner` when set. */
  readonly runners?: RunnerHub | undefined;
  /** The built interface. When set, every path the API and MCP do not answer serves it. */
  readonly webDir?: string | undefined;
  /** Signing in with GitHub, under `/auth`; without it the board takes tokens only. */
  readonly signIn?: Omit<GithubAuthOptions, "board"> | undefined;
  /** Runners asking to be enrolled, which the user approves on the board. */
  readonly enrollments?: EnrollmentDesk | undefined;
  /** Reverse proxies whose X-Forwarded-For entries name the client, for the rate limits; 0 by default. */
  readonly trustedProxies?: number | undefined;
  /** Where refusals by a rate limit and unexpected errors are logged. */
  readonly log?:
    | {
        warn(details: object, message: string): void;
        error(details: object, message: string): void;
      }
    | undefined;
  /** How long a board-event stream waits for an append before it writes a ping; 15 seconds by default. */
  readonly eventStreamPingMs?: number | undefined;
  /** The scheduler's `channelPostWaitMs`, which `subscribe`'s description over MCP names. */
  readonly channelPostWaitMs?: number | undefined;
}

type Env = { Variables: { actor: Actor } };

const ERROR_STATUS: Record<string, 400 | 403 | 404 | 409> = {
  VALIDATION: 400,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  ALREADY_EXISTS: 409,
  CLAIM_CONFLICT: 409,
  INVALID_TRANSITION: 409,
  INVALID_STATE: 409,
};

/** Events a board-event stream reads at once; a full page is followed by another read at once. */
const EVENT_PAGE = 100;

const RetireBodySchema = z.object({ reason: z.string().min(1) });
const RunnerBodySchema = z.object({ name: NameSchema });
/** A rename's new name, which the board checks, refusing a malformed one in words a form can show. */
const RunnerRenameBodySchema = z.object({ name: z.string() });
const EnrollmentApprovalSchema = z.object({ name: NameSchema });
/** The runner a citizen's work outside any project runs on, or null to pin it again on its next turn. */
const HomeRunnerBodySchema = z.object({ runner: NameSchema.nullable() });
/**
 * The runner to move a project to; `withoutBranches` goes ahead while the runner it lives on is
 * away, leaving its branches there.
 */
const ProjectRunnerBodySchema = z.object({
  runner: NameSchema,
  withoutBranches: z.boolean().optional(),
});
/** A model for a citizen, or null for its CLI's own default. */
const ModelBodySchema = z.object({ model: ModelNameSchema.nullable() });
const EffortBodySchema = z.object({ effort: EffortSchema.nullable() });
/** A CLI to switch to, with the model and effort to run there, each its default when left out. */
const CliBodySchema = z.object({
  cli: CliKindSchema,
  model: ModelNameSchema.nullable().optional(),
  effort: EffortSchema.nullable().optional(),
});
/** How many commits of a home's history one request reads. */
const HistoryLimitSchema = z.coerce.number().int().min(1).max(500);
/** Message ids, comma-separated, as the interface asks for the ones its text names. */
const MessageIdsSchema = z
  .string()
  .transform((ids) => ids.split(",").filter((id) => id !== ""))
  .pipe(z.array(UlidSchema).min(1).max(MESSAGE_LOOKUP_LIMIT));
const TimezoneBodySchema = z.object({ timezone: TimeZoneSchema });
const ChannelBodySchema = z.object({
  project: NameSchema.nullable().default(null),
  name: NameSchema,
  purpose: z.string().min(1),
});

function bearer(c: Context<Env>): string | null {
  const header = c.req.header("authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return match?.[1]?.trim() ?? null;
}

/**
 * What the log keeps of an unexpected error. A `SyntaxError` goes without its message, which quotes
 * the text that didn't parse, as a damaged file of the board's.
 */
function loggable({ name, message, stack }: Error): object {
  return name === "SyntaxError"
    ? { name, stack: stack?.replace(message, "…") }
    : { name, message, stack };
}

/** Whether an error is the client hanging up in the middle of its body, which nobody is answered. */
function hungUp(error: Error, c: Context): boolean {
  return c.req.raw.signal.aborted && "code" in error && error.code === "ECONNRESET";
}

/**
 * The board server's HTTP surface: health, an authenticated API for the user and tools, the MCP
 * endpoint, and the built interface.
 */
export function createApp(deps: AppDependencies): Hono<Env> {
  const { board, version, turns, scheduler, models, quotas } = deps;
  const eventStreamPingMs = deps.eventStreamPingMs ?? 15_000;
  const app = new Hono<Env>();

  app.get("/health", (c) => c.json({ ok: true, version }));

  app.onError((error, c) => {
    if (isBoardError(error)) {
      return c.json({ error: error.code, message: error.message }, ERROR_STATUS[error.code] ?? 400);
    }
    if (error instanceof ZodError) {
      return c.json({ error: "VALIDATION", message: error.message }, 400);
    }
    if (error instanceof RunnerProtocolError) {
      return c.json({ error: "RUNNER_PROTOCOL", message: error.message }, 409);
    }
    if (error instanceof RunnerAwayError) {
      return c.json({ error: "RUNNER_AWAY", message: error.message }, 503);
    }
    if (error instanceof MoveSourceAwayError) {
      return c.json({ error: "SOURCE_AWAY", message: error.message }, 409);
    }
    if (!hungUp(error, c)) {
      deps.log?.error(
        { method: c.req.method, path: c.req.path, error: loggable(error) },
        "answered an unexpected error with a 500",
      );
    }
    return c.json({ error: "INTERNAL", message: error.message }, 500);
  });

  const authenticate = async (
    c: Context<Env>,
    next: () => Promise<void>,
  ): Promise<Response | void> => {
    const token = bearer(c);
    const actor = token === null ? null : board.resolveToken(token);
    if (actor === null) {
      return c.json({ error: "UNAUTHORIZED", message: "a valid bearer token is required" }, 401);
    }
    c.set("actor", actor);
    await next();
  };

  const api = new Hono<Env>();
  api.use("*", authenticate);
  // After the token check, so a request without a valid one costs no compression.
  api.use("*", compressJson);
  // An image the user posts from a composer: the body is its bytes, whatever its content type says,
  // and `name` the file's name, which describes it in the markdown answered. It answers before the
  // cap every other write takes, below, so it is held to its own, the image limit. A citizen's
  // token is refused before the body is read, since a turn uploads with `upload_image`.
  api.post("/images", limitBody(IMAGE_BODY_LIMIT_BYTES), async (c) => {
    if (c.get("actor").role !== USER_ROLE) {
      throw new BoardError("FORBIDDEN", "only the user posts an image's bytes");
    }
    const name = ImageNameSchema.optional().parse(c.req.query("name"));
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    return c.json(await board.postImage(c.get("actor"), bytes, name));
  });
  // After the token check, so a body without a valid token is never buffered. Only the methods that
  // carry one, since the limit makes `@hono/node-server` build a whole request to look for a body.
  api.on(["POST", "PUT", "PATCH", "DELETE"], "*", limitBody(API_BODY_LIMIT_BYTES));

  // Identity and society. A GitHub sign-in also says who signed in, with the account's picture,
  // which a sign-in whose picture GitHub did not give on its own avatar host takes from the login.
  api.get("/me", (c) => {
    const signIn = board.signInOf(bearer(c) ?? "");
    return c.json(
      signIn === null
        ? c.get("actor")
        : {
            ...c.get("actor"),
            signIn: {
              login: signIn.login,
              avatarUrl:
                signIn.avatarUrl ?? `https://github.com/${encodeURIComponent(signIn.login)}.png`,
            },
          },
    );
  });
  // Signing out ends the sign-in the bearer token belongs to; the user's own token is not one.
  api.delete("/sign-in", async (c) => c.json({ signedOut: await board.signOut(bearer(c) ?? "") }));
  api.get("/society", async (c) => c.json(await board.society()));
  // The zone crons are read in when they name none, and every prompt tells the time in.
  api.put("/society/timezone", async (c) => {
    const body = TimezoneBodySchema.parse(await jsonBody(c));
    return c.json(await board.setTimezone(c.get("actor"), body.timezone));
  });
  api.get("/version", (c) => c.json({ version }));
  api.get("/agents", async (c) =>
    c.json((await board.listAgents()).map(({ tokenHash: _hash, ...agent }) => agent)),
  );
  api.get("/members", async (c) => c.json(await board.listMembers()));
  // A citizen's, a runner's, a skill's, or a role's name names a folder or a file of the board's,
  // so it is parsed before anything reads one: a NUL or an encoded slash in it would reach the path.
  const nameOf = (c: Context<Env>) => NameSchema.parse(c.req.param("name"));
  // A task's, a thread's, a proposal's, or an image's id names a file of the board's too.
  const idOf = (c: Context<Env>) => UlidSchema.parse(c.req.param("id"));
  // A member's finished turns from the event log and each one's steps, its memory core, its own
  // skills, the conflict copies in its home, and the home's history, read only.
  api.get("/agents/:name/turns", async (c) => {
    const name = nameOf(c);
    await board.readAgent(name);
    return c.json(await board.listTurns(name, Number(c.req.query("limit") ?? "50")));
  });
  api.get("/agents/:name/turns/:turnId", async (c) =>
    c.json(await board.readTranscript(nameOf(c), c.req.param("turnId"))),
  );
  api.get("/agents/:name/memory", async (c) => {
    const name = nameOf(c);
    await board.readAgent(name);
    return c.json({ body: await board.readMemoryCore(name) });
  });
  api.get("/agents/:name/skills", async (c) => {
    const name = nameOf(c);
    await board.readAgent(name);
    return c.json(await board.listAgentSkills(name));
  });
  api.get("/agents/:name/conflicts", async (c) => {
    const name = nameOf(c);
    await board.readAgent(name);
    return c.json(await board.listHomeConflicts(name));
  });
  api.get("/agents/:name/history", async (c) => {
    const name = nameOf(c);
    const limit = HistoryLimitSchema.parse(c.req.query("limit") ?? "30");
    return c.json(await board.homeHistory(name, limit));
  });
  api.get("/agents/:name/history/:commit", async (c) =>
    c.json(await board.homeChange(nameOf(c), c.req.param("commit"))),
  );
  api.get("/roles", async (c) => c.json(await board.listRoles()));
  api.get("/runners", async (c) => c.json(await board.listRunners()));
  // A CLI's quota read on a runner without a turn, for the runners view when its numbers are old or
  // the user refreshes them. Each read starts a CLI process there, so only the user asks.
  api.post("/runners/:name/quota/:cli", async (c) => {
    if (c.get("actor").role !== USER_ROLE) {
      throw new BoardError("FORBIDDEN", "only the user reads a runner's quota");
    }
    const runner = nameOf(c);
    const cli = CliKindSchema.parse(c.req.param("cli"));
    if (quotas === undefined) {
      throw new RunnerAwayError("this server asks no runner for quotas");
    }
    return c.json(await quotas.read(runner, cli));
  });
  // The user's pause of a runner, or of one CLI on it, and its resume; the board refuses anyone else.
  for (const [verb, paused] of [
    ["pause", true],
    ["resume", false],
  ] as const) {
    for (const path of [`/runners/:name/${verb}`, `/runners/:name/${verb}/:cli`]) {
      api.post(path, async (c) => {
        const name = nameOf(c);
        const cli = c.req.param("cli");
        return c.json(
          await board.setRunnerPaused(c.get("actor"), name, {
            paused,
            ...(cli === undefined ? {} : { cli: CliKindSchema.parse(cli) }),
          }),
        );
      });
    }
  }
  // The user renames a runner, with every record that names it, once nothing runs there; the hub,
  // when there is one, checks that and has the runner connect again under its new name.
  api.put("/runners/:name/name", async (c) => {
    const from = nameOf(c);
    const body = RunnerRenameBodySchema.parse(await jsonBody(c));
    return c.json(
      deps.runners === undefined
        ? await board.renameRunner(c.get("actor"), from, body.name)
        : await deps.runners.renameRunner(c.get("actor"), from, body.name),
    );
  });
  // The user removes a runner, with the pins and sessions that name it, once no project lives there
  // and nothing runs there; the hub, when there is one, checks that it is paused or away too, and
  // lets go of it.
  api.delete("/runners/:name", async (c) => {
    const name = nameOf(c);
    return c.json(
      deps.runners === undefined
        ? await board.removeRunner(c.get("actor"), name)
        : await deps.runners.removeRunner(c.get("actor"), name),
    );
  });
  // A new runner's token is shown once, here; the runner reports what it offers when it connects.
  api.post("/runners", async (c) => {
    const body = RunnerBodySchema.parse(await jsonBody(c));
    return c.json(await board.addRunner(c.get("actor"), body.name));
  });
  // Runners waiting to be enrolled, which only the user approves, under a name, or denies.
  const enrollments = deps.enrollments;
  if (enrollments !== undefined) {
    const forUser = (c: Context<Env>): void => {
      if (c.get("actor").role !== USER_ROLE) {
        throw new BoardError("FORBIDDEN", "only the user enrolls runners");
      }
    };
    api.get("/enrollments", (c) => {
      forUser(c);
      return c.json(enrollments.waiting());
    });
    api.post("/enrollments/:code/approve", async (c) => {
      forUser(c);
      const body = EnrollmentApprovalSchema.parse(await jsonBody(c));
      return c.json(await enrollments.approve(c.get("actor"), c.req.param("code"), body.name));
    });
    api.post("/enrollments/:code/deny", (c) => {
      forUser(c);
      enrollments.deny(c.req.param("code"));
      return c.json({ denied: true });
    });
  }
  api.get("/proposals", async (c) => c.json(await board.listProposals()));
  // Every cron, ended ones too; they are set, changed, and ended through their verbs.
  api.get("/crons", async (c) => c.json(await board.listCrons()));
  api.get("/proposals/:id", async (c) => c.json(await board.readProposal(idOf(c))));
  // Where the messages that text names by id are, for the interface to link them.
  api.get("/messages", async (c) =>
    c.json(await board.findMessages(MessageIdsSchema.parse(c.req.query("ids") ?? ""))),
  );
  // A skill proposal's folder as the board took it from its proposer's home, with each file's text.
  api.get("/proposals/:id/files", async (c) => c.json(await board.readSkillFiles(idOf(c))));
  api.get("/signals", async (c) =>
    c.json(await board.listSignals(Number(c.req.query("limit") ?? "100"))),
  );
  // How the society works over a window, with the conditions that hold now marked.
  api.get("/metrics", async (c) => {
    const window = MetricsWindowSchema.parse(c.req.query("window") ?? "7d");
    return c.json(await board.metrics(window, new Set(scheduler?.activeSignals ?? [])));
  });
  // Each citizen's finished turns over a window and the tokens they counted: names and counts only.
  api.get("/tokens", async (c) => {
    const window = MetricsWindowSchema.parse(c.req.query("window") ?? "24h");
    return c.json(await board.tokenUse(window));
  });
  // The shared memory tiers: the society's knowledge topics and its promoted skills.
  api.get("/society/knowledge", async (c) => c.json(await board.listKnowledge(null)));
  api.get("/skills", async (c) => c.json(await board.listSocietySkills()));
  // A society skill's folder as it is published, with each file's text.
  api.get("/skills/:name/files", async (c) => c.json(await board.readSocietySkillFiles(nameOf(c))));

  // Governance the user does directly: retirement, charters, channels.
  api.post("/agents/:name/retire", async (c) => {
    const name = nameOf(c);
    const body = RetireBodySchema.parse(await jsonBody(c));
    const { tokenHash: _hash, ...agent } = await board.retireAgent(c.get("actor"), {
      name,
      reason: body.reason,
    });
    return c.json(agent);
  });
  api.put("/agents/:name/model", async (c) => {
    const name = nameOf(c);
    const body = ModelBodySchema.parse(await jsonBody(c));
    const { tokenHash: _hash, ...agent } = await board.setAgentModel(
      c.get("actor"),
      name,
      body.model,
    );
    return c.json(agent);
  });
  api.put("/agents/:name/effort", async (c) => {
    const name = nameOf(c);
    const body = EffortBodySchema.parse(await jsonBody(c));
    const { tokenHash: _hash, ...agent } = await board.setAgentEffort(
      c.get("actor"),
      name,
      body.effort,
    );
    return c.json(agent);
  });
  api.put("/agents/:name/cli", async (c) => {
    const name = nameOf(c);
    const body = CliBodySchema.parse(await jsonBody(c));
    const { tokenHash: _hash, ...agent } = await board.setAgentCli(c.get("actor"), name, body);
    return c.json(agent);
  });
  api.put("/agents/:name/runner", async (c) => {
    const name = nameOf(c);
    const body = HomeRunnerBodySchema.parse(await jsonBody(c));
    const { tokenHash: _hash, ...agent } = await board.setAgentRunner(
      c.get("actor"),
      name,
      body.runner,
    );
    return c.json(agent);
  });
  // What each CLI offers, asked of the CLI itself.
  api.get("/models/:cli", async (c) => {
    const cli = CliKindSchema.parse(c.req.param("cli"));
    // No runner with the CLI connected, or the CLI failed to list: the interface offers its default.
    return c.json(
      models === undefined
        ? []
        : await models.list(cli).then(
            (listed) => listed.models,
            () => [],
          ),
    );
  });
  // A citizen's choices come from the runner its turns run on, since that runner's install of the
  // CLI decides which models and effort levels exist: its pinned runner, else where its projects
  // live, else any runner with its CLI. `cli` names another CLI to list, one to switch it to.
  api.get("/agents/:name/models", async (c) => {
    const agent = await board.readAgent(nameOf(c));
    if (agent.cli === null) {
      throw new BoardError("INVALID_STATE", `${agent.name} takes no turns, so it has no models`);
    }
    const asked = c.req.query("cli");
    const cli = asked === undefined ? agent.cli : CliKindSchema.parse(asked);
    if (models === undefined) {
      throw new RunnerAwayError("this server asks no runner for models");
    }
    const placed = new Map(
      (await board.listProjects()).map((project) => [project.slug, project.runner]),
    );
    const prefer = [agent.homeRunner, ...agent.memberships.map((slug) => placed.get(slug))].filter(
      (runner): runner is string => runner !== undefined,
    );
    return c.json(await models.list(cli, prefer));
  });
  api.put("/roles/:name", async (c) => {
    const name = nameOf(c);
    const charter = RoleCharterSchema.parse({
      ...z.record(z.string(), z.unknown()).parse(await jsonBody(c)),
      name,
    });
    return c.json(await board.setRoleCharter(c.get("actor"), charter));
  });
  api.post("/channels", async (c) => {
    const body = ChannelBodySchema.parse(await jsonBody(c));
    return c.json({ channel: await board.addChannel(c.get("actor"), body) });
  });

  // Projects, tasks, channels, threads
  api.get("/projects", async (c) => c.json(await board.listProjects()));
  // A slug names a folder of the board's, so it is parsed before anything reads one: a NUL or an
  // encoded slash in it would reach the path.
  const slugOf = (c: Context<Env>) => NameSchema.parse(c.req.param("slug"));
  api.get("/projects/:slug", async (c) => c.json(await board.readProject(slugOf(c))));
  api.get("/projects/:slug/tasks", async (c) => c.json(await board.listTasks(slugOf(c))));
  api.get("/projects/:slug/dashboard", async (c) => c.json(await board.readDashboard(slugOf(c))));
  api.get("/projects/:slug/knowledge", async (c) => {
    const project = await board.readProject(slugOf(c));
    return c.json(await board.listKnowledge(project.slug));
  });
  // One path on a branch of a project's repository, read on the runner the project lives on.
  const branchFile = async (c: Context<Env>, project: string, branch: string, file: string) => {
    if (deps.runners === undefined) {
      throw new BoardError("NOT_FOUND", "this board has no runners to read files from");
    }
    return c.json(await deps.runners.readBranch(project, branch, BranchPathSchema.parse(file)));
  };
  // The project's code as its default branch has it in the clone on its runner.
  const projectFile = async (c: Context<Env>, file: string) => {
    const project = await board.readProject(slugOf(c));
    return branchFile(c, project.slug, project.defaultBranch, file);
  };
  api.get("/projects/:slug/files", (c) => projectFile(c, ""));
  // The user moves a project to another runner, carrying its repository; answered once it ends.
  api.put("/projects/:slug/runner", async (c) => {
    const slug = slugOf(c);
    const body = ProjectRunnerBodySchema.parse(await jsonBody(c));
    if (deps.runners === undefined) {
      throw new BoardError("NOT_FOUND", "this board has no runners to move a project between");
    }
    return c.json(
      await deps.runners.moveProject(c.get("actor"), slug, body.runner, {
        withoutBranches: body.withoutBranches,
      }),
    );
  });
  api.get("/projects/:slug/files/:path{.+}", (c) => projectFile(c, c.req.param("path")));
  api.get("/tasks/:id", async (c) => c.json((await board.findTask(idOf(c))).task));
  api.get("/tasks/:id/thread", async (c) => c.json(await board.listThread(idOf(c))));
  // What a task's work left: one path on its branch.
  const taskFile = async (c: Context<Env>, file: string) => {
    const { task } = await board.findTask(idOf(c));
    return branchFile(c, task.project, `task/${task.id}`, file);
  };
  api.get("/tasks/:id/files", (c) => taskFile(c, ""));
  // What a task's branch changed since it left the default branch, file by file.
  api.get("/tasks/:id/changes", async (c) => {
    const { task } = await board.findTask(idOf(c));
    if (deps.runners === undefined) {
      throw new BoardError("NOT_FOUND", "this board has no runners to read a task's branch from");
    }
    return c.json(await deps.runners.branchChanges(task.project, `task/${task.id}`));
  });
  // What a task's branch did to one file, counted as its changes are.
  api.get("/tasks/:id/diff/:path{.+}", async (c) => {
    const { task } = await board.findTask(idOf(c));
    if (deps.runners === undefined) {
      throw new BoardError("NOT_FOUND", "this board has no runners to read a task's branch from");
    }
    return c.json(
      await deps.runners.branchDiff(
        task.project,
        `task/${task.id}`,
        BranchPathSchema.parse(c.req.param("path")),
      ),
    );
  });
  api.get("/tasks/:id/files/:path{.+}", (c) => taskFile(c, c.req.param("path")));
  // An image a citizen uploaded, as its bytes: it never changes, and only a holder of a token sees
  // it, so a browser keeps it privately for good, and never runs it as anything but an image.
  api.get("/images/:id", async (c) => {
    const { type, bytes } = await board.readImage(idOf(c));
    return c.body(new Uint8Array(bytes), 200, {
      "content-type": IMAGE_MEDIA_TYPES[type],
      "cache-control": "private, max-age=31536000, immutable",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
    });
  });
  api.get("/threads", async (c) => c.json(await board.listThreads()));
  api.get("/requests", async (c) => c.json(await board.listRequests()));
  api.get("/threads/:id", async (c) => {
    const id = idOf(c);
    return c.json({ thread: await board.readThread(id), messages: await board.listThread(id) });
  });
  api.get("/channels", async (c) => c.json(await board.listChannels()));
  // A channel's reference names its folder, so it is parsed before the board reads one as well.
  api.get("/channels/:ref{.+}", async (c) =>
    c.json(await board.listChannel(ChannelRefSchema.parse(c.req.param("ref")))),
  );

  // Board events: the durable log, as a page or as a stream.
  api.get("/events", async (c) => {
    const since = c.req.query("since") ?? null;
    const limit = Number(c.req.query("limit") ?? "200");
    return c.json(await board.readEvents(since === "" ? null : since, limit));
  });
  // `since=latest` starts at the end of the log, for a client that has just read the board's state.
  // An idle stream waits for the board's next append, and writes a ping when none comes, which
  // also picks up another process's appends and makes a connection that died unnoticed close.
  api.get("/events/stream", (c) => {
    let cursor = c.req.query("since") ?? null;
    return streamSSE(c, async (stream) => {
      let appended = false;
      let wake: (() => void) | null = null;
      const unsubscribe = board.onEventAppended(() => {
        appended = true;
        wake?.();
      });
      stream.onAbort(() => wake?.());
      try {
        if (cursor === "latest") {
          cursor = await board.latestEventId();
        }
        while (!stream.aborted && !stream.closed) {
          appended = false;
          const events = await board.readEvents(cursor === "" ? null : cursor, EVENT_PAGE);
          for (const event of events) {
            await stream.writeSSE({ id: event.id, event: event.type, data: JSON.stringify(event) });
            cursor = event.id;
          }
          if (appended || events.length === EVENT_PAGE) {
            continue;
          }
          const woken = await new Promise<boolean>((resolve) => {
            const timer = setTimeout(() => resolve(false), eventStreamPingMs);
            wake = () => {
              clearTimeout(timer);
              resolve(true);
            };
          });
          wake = null;
          if (!woken && !stream.aborted) {
            await stream.writeSSE({ event: "ping", data: "" });
          }
        }
      } finally {
        unsubscribe();
      }
    });
  });

  // Scheduler state and controls; `turns` says of each turn in flight whether it can be steered
  // and stopped.
  api.get("/scheduler", async (c) =>
    c.json({
      paused: await board.isPaused(),
      running: scheduler?.runningPairs ?? [],
      pending: scheduler?.pendingPairs ?? [],
      resident: scheduler?.residentPairs ?? [],
      signals: scheduler?.activeSignals ?? [],
      turns: deps.runners?.liveTurns() ?? [],
    }),
  );
  // The user stops a turn in flight; the turn ends `stopped`, which counts as a decision.
  api.post("/turns/:turnId/stop", async (c) => {
    const actor = c.get("actor");
    if (actor.role !== USER_ROLE) {
      throw new BoardError("FORBIDDEN", "only the user stops a turn");
    }
    const turnId = UlidSchema.parse(c.req.param("turnId"));
    const stopped = (await deps.runners?.stop(turnId, actor.name)) ?? false;
    if (!stopped) {
      throw new BoardError(
        "NOT_FOUND",
        `turn ${turnId} is not in flight, or its runner cannot stop it`,
      );
    }
    return c.json({ stopped });
  });
  api.post("/pause", async (c) => {
    await board.setPaused(c.get("actor"), true);
    return c.json({ paused: true });
  });
  api.post("/resume", async (c) => {
    await board.setPaused(c.get("actor"), false);
    return c.json({ paused: false });
  });
  api.post("/wake", async (c) => {
    const input = WakeRequestSchema.parse(await jsonBody(c));
    return c.json(await board.requestWake(c.get("actor"), input));
  });

  // Live turn events: what agents are doing right now, replayed from a short buffer then streamed.
  api.get("/turns/recent", (c) => {
    const since = Number(c.req.query("since") ?? "0");
    return c.json({ lastSeq: turns?.lastSeq ?? 0, events: turns?.since(since) ?? [] });
  });
  api.get("/turns/stream", (c) => {
    const since = Number(c.req.query("since") ?? "0");
    return streamSSE(c, async (stream) => {
      if (turns === undefined) {
        return;
      }
      const queue: LiveTurnEvent[] = turns.since(since);
      let wake: (() => void) | null = null;
      const unsubscribe = turns.subscribe((event) => {
        queue.push(event);
        wake?.();
      });
      try {
        while (!stream.aborted && !stream.closed) {
          while (queue.length > 0) {
            const item = queue.shift();
            if (item !== undefined) {
              await stream.writeSSE({
                id: String(item.seq),
                event: "turn",
                data: JSON.stringify(item),
              });
            }
          }
          await Promise.race([
            new Promise<void>((resolve) => {
              wake = resolve;
            }),
            stream.sleep(15_000),
          ]);
          wake = null;
          if (queue.length === 0) {
            await stream.writeSSE({ event: "ping", data: "" });
          }
        }
      } finally {
        unsubscribe();
      }
    });
  });

  api.post("/verbs/:verb", async (c) => {
    const verb = VerbNameSchema.parse(c.req.param("verb"));
    const input: unknown = await c.req.json().catch(() => ({}));
    const result = await board.invoke(c.get("actor"), verb, input ?? {});
    return c.json(result ?? null);
  });

  app.route("/api", api);
  // What anyone may ask without a token, limited per client address.
  const trustedProxies = deps.trustedProxies ?? 0;
  const limited = (limit: { limit: number; windowMs: number }, what: string) =>
    rateLimit({ limiter: new RateLimiter(limit), trustedProxies, what, log: deps.log });
  app.route(
    "/auth",
    githubAuthRoutes({
      board,
      github: null,
      ...deps.signIn,
      limit: limited(SIGN_IN_LIMIT, "sign-ins"),
    }),
  );
  // Ahead of the interface, which would answer it with its page.
  app.route("/.well-known", appleAppSiteAssociation(deps.signIn?.github ?? null));
  if (deps.runners !== undefined) {
    app.route(
      "/runner",
      runnerRoutes(
        board,
        deps.runners,
        deps.enrollments,
        limited(ENROLL_LIMIT, "enrollment requests"),
      ),
    );
  }

  app.all("/mcp", async (c) => {
    const token = bearer(c);
    const actor = token === null ? null : board.resolveToken(token);
    if (actor === null) {
      return c.json({ error: "UNAUTHORIZED", message: "a valid bearer token is required" }, 401);
    }
    return handleMcpRequest(board, actor, c.req.raw, version, {
      channelPostWaitMs: deps.channelPostWaitMs,
    });
  });

  // Compressed, since the bundle is a megabyte raw and often crosses a slow forwarded link. The
  // API answers before this route and compresses only its JSON (`compressJson`), so no compressor
  // ever holds back one of its event streams.
  if (deps.webDir !== undefined) {
    app.get("*", compress(), spaHandler(deps.webDir));
  }

  return app;
}
