import type {
  AgentEvent,
  CliGap,
  CliKind,
  CliQuota,
  ModelOption,
  Name,
  ResumeFailure,
  TurnExitReason,
  TurnStatus,
  Usage,
} from "@stellaris/shared";
import type { TurnControl } from "./control.js";

export type SessionId = string;

export interface AgentSpec {
  readonly agent: Name;
  readonly project: Name;
  readonly cli: CliKind;
  /** The runner executing the turn; adapters stamp it on `turn_started`. */
  readonly runner: Name;
  /** The agent-project worktree. */
  readonly cwd: string;
  /** The project's canonical clone the worktree hangs off; git writes its metadata there. */
  readonly repoDir: string;
  /** The agent's home directory: memory, skills, notes, and the rendered CLI config directories. */
  readonly configHome: string;
  /** The board's read-only markdown projection on this runner. */
  readonly boardDir: string;
  readonly model?: string | undefined;
  /** The reasoning effort set on the agent; the model's own default applies when unset. */
  readonly effort?: string | undefined;
}

export interface TurnLimits {
  /** How long a turn may run before it is stopped, or null for no limit. */
  readonly timeoutMs: number | null;
  /** Rounds of tool calls a turn may take, null for no limit, or the backend's default when unset. */
  readonly maxTurns?: number | null | undefined;
  readonly maxBudgetUsd?: number | undefined;
}

/** Everything a CLI needs for one turn, in CLI-agnostic terms. */
export interface TurnRequest {
  readonly spec: AgentSpec;
  readonly session: SessionId;
  /** True when the session id was just chosen and nothing exists to resume. */
  readonly newSession: boolean;
  readonly prompt: string;
  /** The rendered instructions: charter, society norms, memory core, and skills index. */
  readonly instructions: string;
  readonly mcp: { readonly url: string; readonly token: string };
  readonly limits: TurnLimits;
  /** JSON Schema for the structured status the turn must end with. */
  readonly statusSchema: Record<string, unknown>;
  /** The running total the session reported after its last turn, which a resumed session starts from. */
  readonly costSoFarUsd?: number | undefined;
  /** The session's running usage after its last turn, when the board holds it for the session. */
  readonly usageSoFar?: Usage | undefined;
}

export interface TurnResult {
  readonly events: readonly AgentEvent[];
  readonly finalText: string;
  readonly usage: Usage;
  readonly costUsd: number;
  readonly status: TurnStatus | null;
  readonly exitReason: TurnExitReason;
  readonly error?: string | undefined;
  /**
   * The session the CLI actually used. Set when it differs from the requested one, for CLIs
   * that assign their own ids on the first turn; the runner records it for the next turn.
   */
  readonly session?: SessionId | undefined;
  /** The model the CLI reported running for this turn, when it reports one. */
  readonly model?: string | undefined;
  /** The session's running total after this turn, for CLIs that report one; `costUsd` is this turn's share. */
  readonly sessionCostUsd?: number | undefined;
  /** The session's running usage after this turn, for CLIs that report one; `usage` is this turn's share. */
  readonly sessionUsage?: Usage | undefined;
  /**
   * The whole input of the turn's latest model call in the session's own thread, cached or not,
   * sub-agents' calls left out: how large the session had grown. Absent when it made no call.
   */
  readonly contextTokens?: number | undefined;
  /** The CLI's plan quota as the turn's stream last reported it, when it reported any. */
  readonly quota?: CliQuota | undefined;
  /** Set when the CLI could not resume the requested session, which failed the turn before any model call. */
  readonly resumeFailed?: ResumeFailure | undefined;
  /**
   * Set when the turn failed in a way a minute may cure: the model service turned it away, as when
   * it was overloaded or failed on its side, once the CLI's own retries ran out, or the request was
   * cut off on its way. A plan's usage limit is not transient, nor any other refusal.
   */
  readonly transient?: boolean | undefined;
}

/**
 * Thrown by an adapter whose CLI could not resume the requested session, before any model call. An
 * adapter never starts another session in its place: the server decides whether the conversation
 * starts afresh, so the prompt it builds always matches the session.
 */
export class ResumeError extends Error {
  override readonly name = "ResumeError";

  constructor(
    readonly failure: ResumeFailure,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Thrown by an adapter whose turn failed before its CLI opened the session, so before any model
 * call, in a way a minute may cure, as when the board was out of its reach: the turn is
 * `transient`, so its wake goes again.
 */
export class TransientError extends Error {
  override readonly name = "TransientError";
}

/** What a resident session needs at start: everything a turn needs except the prompt. */
export interface ResidentStart {
  readonly session: SessionId;
  readonly newSession: boolean;
  readonly instructions: string;
  readonly mcp: { readonly url: string; readonly token: string };
  readonly limits: TurnLimits;
  readonly statusSchema: Record<string, unknown>;
  /** The running total the session reported after its last turn, which a resumed session starts from. */
  readonly costSoFarUsd?: number | undefined;
  /** The session's running usage after its last turn, when the board holds it for the session. */
  readonly usageSoFar?: Usage | undefined;
}

/** A warm session: the CLI process stays alive between turns and each prompt becomes one turn. */
export interface ResidentSession {
  /** The session in use, which may differ from the requested one for CLIs that assign their own ids. */
  readonly session: SessionId;
  runTurn(
    prompt: string,
    onEvent?: (event: AgentEvent) => void,
    control?: TurnControl,
  ): Promise<TurnResult>;
  close(): Promise<void>;
}

/** One interface for every CLI. */
export interface AgentBackend {
  readonly kind: CliKind;
  /** Whether a running turn takes input through its `TurnControl`, cold or warm. */
  readonly steers?: boolean | undefined;
  /** Whether a running turn stops through its `TurnControl`, ending `stopped`. */
  readonly stops?: boolean | undefined;
  newSession(spec: AgentSpec): Promise<SessionId>;
  runTurn(
    request: TurnRequest,
    onEvent?: (event: AgentEvent) => void,
    control?: TurnControl,
  ): Promise<TurnResult>;
  interrupt?(session: SessionId): Promise<void>;
  /**
   * Backends that can keep a session warm implement this; the runner uses it for resident roles.
   * The turn that starts the session hands over its control, so a stop may end a start that waits.
   */
  startResident?(
    spec: AgentSpec,
    start: ResidentStart,
    control?: TurnControl,
  ): Promise<ResidentSession>;
  /** The models the CLI offers, from its own listing, for choosing a citizen's model. */
  listModels?(): Promise<ModelOption[]>;
  /**
   * The CLI's plan quota, asked of the CLI without a turn: a read of its usage that makes no model
   * call, so it spends none of the quota it reports.
   */
  readQuota?(): Promise<CliQuota>;
  /**
   * What the CLI lacks on this machine to run a turn, its program or a sign-in, asked without a
   * turn or a model call, so it spends no quota; null when it lacks neither. It bounds its own
   * time, and throws when it cannot tell.
   */
  checkSetup?(): Promise<CliSetupGap | null>;
}

/** What a CLI lacks on this machine to run a turn, and in the CLI's own terms what gives it that. */
export interface CliSetupGap {
  readonly gap: CliGap;
  /** What is missing, as a clause for the runner's log, as "agy has no sign-in". */
  readonly detail: string;
  /** What gives it that, as a clause for the runner's log, starting with a verb. */
  readonly fix: string;
}

export const ZERO_USAGE: Usage = Object.freeze({
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
});
