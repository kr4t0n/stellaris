import { isDeepStrictEqual } from "node:util";
import type { CliGaps } from "@stellaris/shared";
import type { CliSetupCheck } from "./cli-setup.js";

/**
 * Keeps the board's word on what the runner's CLIs lack current while a connection is open: checks
 * each CLI last found signed out again every `recheckMs`, and reports what the CLIs lack whenever
 * that differs from what the board was last told, whichever check found it.
 */
export class CliGapWatch {
  private wake: (() => void) | null = null;

  constructor(
    private readonly setup: CliSetupCheck,
    /** Tells the board, trying again as it sees fit; it never rejects, and ends once `signal` aborts. */
    private readonly report: (gaps: CliGaps, signal: AbortSignal) => Promise<void>,
    private readonly recheckMs: number,
  ) {}

  /** Another check, as the one before a quota read, may have changed what the CLIs lack. */
  changed(): void {
    this.wake?.();
  }

  /**
   * Watches one connection, whose hello told the board `told`, until `signal` aborts, and ends once
   * the check under way then has. One connection at a time.
   */
  async run(told: CliGaps, signal: AbortSignal): Promise<void> {
    let known = told;
    let due = false;
    const arm = (): ReturnType<typeof setTimeout> =>
      setTimeout(() => {
        due = true;
        this.wake?.();
      }, this.recheckMs);
    let timer = arm();
    const aborted = (): void => this.wake?.();
    signal.addEventListener("abort", aborted, { once: true });
    try {
      while (!signal.aborted) {
        const now = this.setup.last ?? {};
        if (!isDeepStrictEqual(now, known)) {
          await this.report(now, signal);
          known = now;
        } else if (due) {
          due = false;
          await this.setup.recheckSignedOut();
          timer = arm();
        } else {
          await new Promise<void>((resolve) => {
            this.wake = resolve;
          });
          this.wake = null;
        }
      }
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", aborted);
    }
  }
}
