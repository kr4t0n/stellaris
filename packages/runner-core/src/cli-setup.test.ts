import { describe, expect, it } from "vitest";
import { CliSetupCheck, cliSetupWarning } from "./cli-setup.js";
import type { AgentBackend, CliSetupGap } from "./types.js";

const MISSING: CliSetupGap = {
  gap: "missing",
  detail: "agy is not on its PATH",
  fix: "install agy there, or leave antigravity out of STELLARIS_CLIS",
};
const SIGNED_OUT: CliSetupGap = {
  gap: "signed_out",
  detail: "agy has no sign-in",
  fix: "sign it in as the account the runner runs as, with agy acp --login --disable-telemetry",
};

/** A backend whose check answers what the test last set. */
function backend(kind: AgentBackend["kind"], answer: () => CliSetupGap | null | Error) {
  return {
    kind,
    newSession: () => Promise.resolve("s"),
    runTurn: () => Promise.reject(new Error("no turns here")),
    checkSetup: () => {
      const now = answer();
      return now instanceof Error ? Promise.reject(now) : Promise.resolve(now);
    },
  } satisfies AgentBackend;
}

function log(said: string[]) {
  return {
    info: (_context: object, message: string) => said.push(`info: ${message}`),
    warn: (_context: object, message: string) => said.push(`warn: ${message}`),
    error: (_context: object, message: string) => said.push(`error: ${message}`),
  };
}

describe("CliSetupCheck", () => {
  it("reports each CLI's gap, warns when one appears or changes, notes when it closes, and says once when a check could not tell", async () => {
    let answer: CliSetupGap | null | Error = null;
    const said: string[] = [];
    const check = new CliSetupCheck(log(said), {
      // Claude's backend has no check, so the runner says nothing of it.
      claude: {
        kind: "claude",
        newSession: () => Promise.resolve("s"),
        runTurn: () => Promise.reject(new Error("no")),
      },
      antigravity: backend("antigravity", () => answer),
    });
    // Nothing to say about a CLI that always had what it needs.
    expect(await check.check()).toEqual({});
    expect(said).toEqual([]);

    answer = MISSING;
    expect(await check.check()).toEqual({ antigravity: "missing" });
    expect(await check.check()).toEqual({ antigravity: "missing" });
    answer = SIGNED_OUT;
    expect(await check.check()).toEqual({ antigravity: "signed_out" });
    answer = null;
    expect(await check.check()).toEqual({});
    expect(said).toEqual([
      `warn: ${cliSetupWarning("antigravity", MISSING)}`,
      `warn: ${cliSetupWarning("antigravity", SIGNED_OUT)}`,
      "info: antigravity can run turns on this runner now",
    ]);

    // A check that could not tell leaves the CLI out, and warns once while it keeps failing.
    answer = new Error("agy acp did not answer session/new within 15000 ms");
    expect(await check.check()).toEqual({});
    expect(await check.check()).toEqual({});
    expect(said.slice(3)).toEqual([
      "warn: could not check whether antigravity can run turns on this runner",
    ]);
  });

  it("checks every CLI at once and words the warning with the CLI's own detail and fix", async () => {
    const said: string[] = [];
    const check = new CliSetupCheck(log(said), {
      codex: backend("codex", () => SIGNED_OUT),
      antigravity: backend("antigravity", () => MISSING),
    });
    expect(await check.check()).toEqual({ codex: "signed_out", antigravity: "missing" });
    expect(said).toHaveLength(2);
    expect(cliSetupWarning("antigravity", MISSING)).toBe(
      "this runner offers antigravity, but agy is not on its PATH, so every antigravity turn on it fails: install agy there, or leave antigravity out of STELLARIS_CLIS. The board marks this runner until it connects with that fixed, as after a restart",
    );
  });
});
