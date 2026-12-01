import { CliKindSchema, type CliGap, type CliGaps, type CliKind } from "@stellaris/shared";
import { describeError } from "./errors.js";
import type { RunnerLog } from "./executor.js";
import type { AgentBackend, CliSetupGap } from "./types.js";

/** What the log last said of a CLI: its gap, that it lacks nothing, or that its check failed. */
type Logged = CliGap | "ready" | "unknown";

/** The warning a runner logs for a CLI it offers that lacks something to run a turn there. */
export function cliSetupWarning(cli: CliKind, found: CliSetupGap): string {
  return `this runner offers ${cli}, but ${found.detail}, so every ${cli} turn on it fails: ${found.fix}. The board marks this runner until it connects with that fixed, as after a restart`;
}

/**
 * The runner's watch on the CLIs it offers, as each one's backend checks itself: its program and its
 * sign-in. It checks when asked, at startup and when the runner connects again once a connection
 * has dropped, and warns when a CLI's gap appears or changes, notes when it closes, and warns once
 * while a check fails, so a runner that reconnects often warns once. It is only a warning: the
 * runner offers the CLI all the same, and its turns fail in the CLI's own words.
 */
export class CliSetupCheck {
  private readonly logged = new Map<CliKind, Logged>();
  private answer: CliGaps | undefined;

  constructor(
    private readonly log: RunnerLog,
    private readonly backends: Partial<Record<CliKind, AgentBackend>>,
  ) {}

  /** What the last check found, or undefined before the first; a hello that asks nothing new sends it. */
  get last(): CliGaps | undefined {
    return this.answer;
  }

  /** Each offered CLI's gap, for those that have one; a CLI with no check, or whose check failed, is left out. */
  async check(): Promise<CliGaps> {
    const found = await Promise.all(
      CliKindSchema.options.map(async (cli): Promise<readonly [CliKind, CliGap] | null> => {
        const backend = this.backends[cli];
        if (backend?.checkSetup === undefined) {
          return null;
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
          return null;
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
        return gap === null ? null : [cli, gap.gap];
      }),
    );
    this.answer = Object.fromEntries(found.filter((entry) => entry !== null));
    return this.answer;
  }
}
