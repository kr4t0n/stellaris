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

  it("checks a CLI it last found signed out again before its quota is read, and no other", async () => {
    let answer: CliSetupGap | null | Error = SIGNED_OUT;
    let checks = 0;
    const said: string[] = [];
    const check = new CliSetupCheck(log(said), {
      claude: {
        kind: "claude",
        newSession: () => Promise.resolve("s"),
        runTurn: () => Promise.reject(new Error("no")),
      },
      antigravity: backend("antigravity", () => {
        checks += 1;
        return answer;
      }),
    });
    // Before the first check, and for a CLI with no check, there is nothing to go by.
    expect(await check.signedOut("antigravity")).toBeNull();
    expect(await check.signedOut("claude")).toBeNull();
    expect(checks).toBe(0);

    expect(await check.check()).toEqual({ antigravity: "signed_out" });
    // Still signed out: the gap, with `last` unchanged and no second warning.
    expect(await check.signedOut("antigravity")).toEqual(SIGNED_OUT);
    expect(checks).toBe(2);
    expect(check.last).toEqual({ antigravity: "signed_out" });
    expect(said).toEqual([`warn: ${cliSetupWarning("antigravity", SIGNED_OUT)}`]);

    // Signed in since: nothing in the way, and the gap is closed, so the next read checks nothing.
    answer = null;
    expect(await check.signedOut("antigravity")).toBeNull();
    expect(checks).toBe(3);
    expect(check.last).toEqual({});
    expect(said.slice(1)).toEqual(["info: antigravity can run turns on this runner now"]);
    expect(await check.signedOut("antigravity")).toBeNull();
    expect(checks).toBe(3);

    // A CLI found missing is not checked again: its read fails at once on its own.
    answer = MISSING;
    expect(await check.check()).toEqual({ antigravity: "missing" });
    expect(await check.signedOut("antigravity")).toBeNull();
    expect(checks).toBe(4);

    // A check that cannot tell lets the read go ahead, and the last answer stands: it found no
    // sign-in, so the next read checks again.
    answer = SIGNED_OUT;
    await check.check();
    answer = new Error("agy acp did not answer session/new within 15000 ms");
    expect(await check.signedOut("antigravity")).toBeNull();
    expect(check.last).toEqual({ antigravity: "signed_out" });
    answer = null;
    expect(await check.signedOut("antigravity")).toBeNull();
    expect(checks).toBe(7);
    expect(check.last).toEqual({});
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
    expect(cliSetupWarning("antigravity", SIGNED_OUT)).toMatch(
      /\. The board marks this runner until a check finds it signed in$/,
    );
  });
});
