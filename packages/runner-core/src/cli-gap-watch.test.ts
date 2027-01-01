import type { CliGaps } from "@stellaris/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CliGapWatch } from "./cli-gap-watch.js";
import { CliSetupCheck } from "./cli-setup.js";
import type { AgentBackend, CliSetupGap } from "./types.js";

const SIGNED_OUT: CliSetupGap = { gap: "signed_out", detail: "no sign-in", fix: "sign it in" };
const MISSING: CliSetupGap = { gap: "missing", detail: "not on its PATH", fix: "install it" };
const EVERY = 5 * 60_000;

/** A watch over two CLIs whose checks answer what the test last set, each check counted. */
function watched(answers: {
  antigravity: CliSetupGap | null | Error;
  grok: CliSetupGap | null | Error;
}) {
  const checks = { antigravity: 0, grok: 0 };
  const backend = (kind: "antigravity" | "grok"): AgentBackend => ({
    kind,
    newSession: () => Promise.resolve("s"),
    runTurn: () => Promise.reject(new Error("no turns here")),
    checkSetup: () => {
      checks[kind] += 1;
      const now = answers[kind];
      return now instanceof Error ? Promise.reject(now) : Promise.resolve(now);
    },
  });
  const setup = new CliSetupCheck(
    { info() {}, warn() {}, error() {} },
    { antigravity: backend("antigravity"), grok: backend("grok") },
  );
  const reports: CliGaps[] = [];
  const report = vi.fn<(gaps: CliGaps) => Promise<void>>((gaps) => {
    reports.push(gaps);
    return Promise.resolve();
  });
  return { setup, checks, reports, report, watch: new CliGapWatch(setup, report, EVERY) };
}

describe("CliGapWatch", () => {
  const closing = new Set<AbortController>();

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    for (const each of closing) {
      each.abort();
    }
    closing.clear();
    vi.useRealTimers();
  });

  /** An open connection, closed by the test or after it. */
  function connection(): AbortController {
    const open = new AbortController();
    closing.add(open);
    return open;
  }

  it("checks a CLI last found signed out once an interval, and no other, until it is signed in, and reports that once", async () => {
    const answers = { antigravity: SIGNED_OUT as CliSetupGap | null, grok: MISSING };
    const { setup, checks, reports, watch } = watched(answers);
    const told = await setup.check();
    expect(checks).toEqual({ antigravity: 1, grok: 1 });
    void watch.run(told, connection().signal);

    await vi.advanceTimersByTimeAsync(EVERY - 1);
    expect(checks.antigravity).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(checks.antigravity).toBe(2);
    await vi.advanceTimersByTimeAsync(11 * EVERY);
    // Left signed out for an hour: 12 checks, and nothing to tell the board.
    expect(checks.antigravity).toBe(13);
    expect(reports).toEqual([]);

    answers.antigravity = null;
    await vi.advanceTimersByTimeAsync(EVERY);
    expect(reports).toEqual([{ grok: "missing" }]);
    await vi.advanceTimersByTimeAsync(12 * EVERY);
    expect(checks).toEqual({ antigravity: 14, grok: 1 });
    expect(reports).toHaveLength(1);
  });

  it("keeps a gap a check could not tell of, and reports one that changed", async () => {
    const answers: Parameters<typeof watched>[0] = { antigravity: null, grok: SIGNED_OUT };
    const { setup, checks, reports, watch } = watched(answers);
    void watch.run(await setup.check(), connection().signal);

    answers.grok = new Error("Grok Build did not answer");
    await vi.advanceTimersByTimeAsync(2 * EVERY);
    expect(checks.grok).toBe(3);
    expect(reports).toEqual([]);

    answers.grok = MISSING;
    await vi.advanceTimersByTimeAsync(2 * EVERY);
    // Missing now, it is not checked again.
    expect(checks).toEqual({ antigravity: 1, grok: 4 });
    expect(reports).toEqual([{ grok: "missing" }]);
  });

  it("reports at once what another check found, one made while a report was on its way too", async () => {
    const answers: Parameters<typeof watched>[0] = { antigravity: SIGNED_OUT, grok: SIGNED_OUT };
    const { setup, reports, report, watch } = watched(answers);
    void watch.run(await setup.check(), connection().signal);
    await vi.advanceTimersByTimeAsync(0);

    const sent = Promise.withResolvers<void>();
    report.mockImplementationOnce((gaps) => {
      reports.push(gaps);
      return sent.promise;
    });
    answers.antigravity = null;
    await setup.signedOut("antigravity");
    watch.changed();
    await vi.advanceTimersByTimeAsync(0);
    expect(reports).toEqual([{ grok: "signed_out" }]);

    answers.grok = null;
    await setup.signedOut("grok");
    watch.changed();
    sent.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(reports).toEqual([{ grok: "signed_out" }, {}]);
  });

  it("checks and reports nothing once its connection has ended, and tells the next what changed between", async () => {
    const answers: Parameters<typeof watched>[0] = { antigravity: SIGNED_OUT, grok: null };
    const { setup, checks, reports, watch } = watched(answers);
    const told = await setup.check();
    const first = connection();
    const running = watch.run(told, first.signal);
    await vi.advanceTimersByTimeAsync(0);
    first.abort();
    await running;
    await vi.advanceTimersByTimeAsync(2 * EVERY);
    expect(checks.antigravity).toBe(1);

    // A quota read's check that outlived the connection, after the next hello said `told`.
    answers.antigravity = null;
    await setup.signedOut("antigravity");
    watch.changed();
    expect(reports).toEqual([]);
    void watch.run(told, connection().signal);
    await vi.advanceTimersByTimeAsync(0);
    expect(reports).toEqual([{}]);
  });
});
