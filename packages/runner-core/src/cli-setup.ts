import { CliKindSchema, type CliGap, type CliGaps, type CliKind } from "@stellaris/shared";
import { describeError } from "./errors.js";
import type { RunnerLog } from "./executor.js";
import type { AgentBackend, CliSetupGap } from "./types.js";

/** What the log last said of a CLI: its gap, that it lacks nothing, or that its check failed. */
type Logged = CliGap | "ready" | "unknown";

/** What one check found: a gap, none, or that it could not tell. */
type Found = CliSetupGap | "ready" | "unknown";

/** What ends the board's mark of each gap. */
const MARKED_UNTIL: Readonly<Record<CliGap, string>> = {
  missing: "it connects with that fixed, as after a restart",
  signed_out: "a check finds it signed in",
};

/** The warning a runner logs for a CLI it offers that lacks something to run a turn there. */
export function cliSetupWarning(cli: CliKind, found: CliSetupGap): string {
  return `this runner offers ${cli}, but ${found.detail}, so every ${cli} turn on it fails: ${found.fix}. The board marks this runner until ${MARKED_UNTIL[found.gap]}`;
}

/** Why a runner refuses to read the quota of a CLI it found signed out, in the CLI's own terms. */
export function signedOutQuota(found: CliSetupGap): string {
  return `${found.detail} on this runner, so it has no quota to read: ${found.fix}`;
}

/**
 * The runner's watch on the CLIs it offers, as each one's backend checks itself: its program and its
 * sign-in. It checks when asked, at startup and when the runner connects again once a connection
 * has dropped, and checks a CLI it last found signed out again before its quota is read and, for
 * `CliGapWatch`, every few minutes while connected. It warns when a CLI's gap appears or changes,
 * notes when it closes, and warns once while a check fails, so a runner that reconnects often warns
 * once. It is only a warning: the runner offers the CLI all the same, and its turns fail in the
 * CLI's own words.
 */
export class CliSetupCheck {
  private readonly logged = new Map<CliKind, Logged>();
  private answer: CliGaps | undefined;

  constructor(
    private readonly log: RunnerLog,
    private readonly backends: Partial<Record<CliKind, AgentBackend>>,
  ) {}

  /** What the checks last found, or undefined before the first; a hello that asks nothing new sends it. */
  get last(): CliGaps | undefined {
    return this.answer;
  }

  /** Each offered CLI's gap, for those that have one; a CLI with no check, or whose check failed, is left out. */
  async check(): Promise<CliGaps> {
    const found = await Promise.all(
      CliKindSchema.options.map(async (cli) => {
        const one = await this.checkOne(cli);
        return typeof one === "string" ? null : ([cli, one.gap] as const);
      }),
    );
    this.answer = Object.fromEntries(found.filter((entry) => entry !== null));
    return this.answer;
  }

  /**
   * What keeps `cli` signed out now, asked of its check again only when the last check found it so,
   * since agy's quota read waits a minute for a sign-in code nobody can type. A sign-in made since
   * that check is found here, so the read goes ahead and the gap closes in `last`, which spares the
   * next read a check. A check that cannot tell lets the read go ahead too, but found no sign-in, so
   * `last` keeps the gap. Null when the last check found it signed in, missing, or unchecked, or
   * this one finds it signed in or cannot tell.
   */
  async signedOut(cli: CliKind): Promise<CliSetupGap | null> {
    if (this.answer?.[cli] !== "signed_out") {
      return null;
    }
    const found = await this.checkOne(cli);
    if (found === "unknown") {
      return null;
    }
    const gap = found === "ready" ? null : found;
    // The answer as it is now, since a whole check may have replaced it meanwhile.
    const others = Object.entries(this.answer ?? {}).filter(([kind]) => kind !== cli);
    this.answer = Object.fromEntries(gap === null ? others : [...others, [cli, gap.gap]]);
    return gap?.gap === "signed_out" ? gap : null;
  }

  /** Checks each CLI last found signed out again, as `signedOut` does, and no other. */
  async recheckSignedOut(): Promise<void> {
    await Promise.all(CliKindSchema.options.map((cli) => this.signedOut(cli)));
  }

  /** What `cli`'s check finds, logged as it changes; a CLI with no check counts as ready. */
  private async checkOne(cli: CliKind): Promise<Found> {
    const backend = this.backends[cli];
    if (backend?.checkSetup === undefined) {
      return "ready";
    }
    let gap: CliSetupGap | null;
    try {
      gap = await backend.checkSetup();
    } catch (error) {
      if (this.logged.get(cli) !== "unknown") {
        this.log.warn(
          { cli, error: describeError(error) },
          `could not check whether ${cli} can run turns on this runner`,
        );
        this.logged.set(cli, "unknown");
      }
      return "unknown";
    }
    const now: Logged = gap === null ? "ready" : gap.gap;
    const before = this.logged.get(cli);
    if (now !== before) {
      if (gap !== null) {
        this.log.warn({ cli, gap: gap.gap }, cliSetupWarning(cli, gap));
      } else if (before !== undefined) {
        this.log.info({ cli }, `${cli} can run turns on this runner now`);
      }
      this.logged.set(cli, now);
    }
    return gap ?? "ready";
  }
}
