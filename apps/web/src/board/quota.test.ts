import { CliQuotaSchema, RunnerSchema, type CliQuotaInput, type Runner } from "@stellaris/shared";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import quotaCases from "../../../ios/fixtures/cases/quota.json?raw";
import { ago, span } from "../lib/format.js";
import {
  QUOTA_STALE_MS,
  meterTone,
  quotaBalance,
  quotaLine,
  quotaRowState,
  quotaRows,
  quotaStale,
  quotaWords,
  until,
  windowReading,
} from "./quota.js";

const NOON = Date.parse("2026-10-13T12:00:00.000Z");

function quota(input: Partial<CliQuotaInput> = {}) {
  return CliQuotaSchema.parse({
    observedAt: "2026-10-13T11:55:00.000Z",
    source: "turn",
    status: "allowed",
    ...input,
  });
}

const FIVE_HOUR = {
  key: "five_hour",
  minutes: 300,
  usedPercent: 35,
  resetsAt: "2026-10-13T16:50:00.000Z",
  observedAt: "2026-10-13T11:55:00.000Z",
};

/** One of Antigravity's buckets, which all reset at 15:50 here. */
function agyWindow(key: string, label: string, minutes: number, usedPercent: number) {
  return {
    key,
    label,
    minutes,
    usedPercent,
    resetsAt: "2026-10-13T15:50:00.000Z",
    observedAt: "2026-10-13T11:55:00.000Z",
  };
}

/** One of Antigravity's pools, spent until `limitedUntil` unless that is null. */
function agyPool(key: string, limitedUntil: string | null) {
  return {
    key,
    limited: limitedUntil !== null,
    limitedUntil,
    observedAt: "2026-10-13T11:55:00.000Z",
  };
}

function runner(name: string, quotas: Runner["quotas"], status = "connected"): Runner {
  return RunnerSchema.parse({
    name,
    os: "linux",
    clis: ["claude", "codex"],
    capabilities: [],
    status,
    quotas,
  });
}

describe("quotaStale", () => {
  it("wants numbers never reported, or reported a quarter of an hour ago or more", () => {
    expect(quotaStale(undefined, NOON)).toBe(true);
    const observed = quota({ observedAt: new Date(NOON - QUOTA_STALE_MS + 1).toISOString() });
    expect(quotaStale(observed, NOON)).toBe(false);
    expect(quotaStale(observed, NOON + 1)).toBe(true);
  });
});

describe("quotaRows", () => {
  it("lists each runner's CLIs, and gives runners with the same numbers one row", () => {
    const same = quota({ plan: "max", windows: [FIVE_HOUR] });
    const rows = quotaRows([
      runner("pod", { claude: same }),
      runner(
        "merlin",
        { claude: quota({ ...same, observedAt: "2026-10-13T11:58:00.000Z" }) },
        "disconnected",
      ),
      runner("spare", {
        claude: quota({ plan: "max", windows: [{ ...FIVE_HOUR, usedPercent: 60 }] }),
      }),
    ]);
    expect(
      rows.map((row) => [row.cli, row.runners, row.quota === undefined, row.connected]),
    ).toEqual([
      ["claude", ["pod", "merlin"], false, true],
      ["codex", ["pod"], true, true],
      ["codex", ["merlin"], true, false],
      ["claude", ["spare"], false, true],
      ["codex", ["spare"], true, true],
    ]);
  });
});

describe("readings", () => {
  it("says how long until a time in minutes, hours, or days", () => {
    expect(until(30_000)).toBe("1m");
    expect(until(42 * 60_000)).toBe("42m");
    expect(until((4 * 60 + 12) * 60_000)).toBe("4h 12m");
    expect(until((3 * 24 + 6) * 3_600_000)).toBe("3d 6h");
  });

  it("reads a window's fill, percent, and reset, and one reset since as reset", () => {
    expect(windowReading({ ...FIVE_HOUR }, NOON)).toEqual({
      name: "5h",
      percent: 35,
      label: "35%",
      reset: "resets in 4h 50m",
      high: false,
    });
    expect(windowReading({ ...FIVE_HOUR, usedPercent: 104.4 }, NOON)).toMatchObject({
      percent: 100,
      label: "104%",
      high: true,
    });
    expect(windowReading({ ...FIVE_HOUR, usedPercent: null, resetsAt: null }, NOON)).toMatchObject({
      percent: null,
      label: "?",
      reset: "",
    });
    expect(windowReading({ ...FIVE_HOUR, resetsAt: "2026-10-13T11:59:00.000Z" }, NOON)).toEqual({
      name: "5h",
      percent: null,
      label: "reset",
      reset: "reset since read",
      high: false,
    });
  });

  it("shows a percent rounded down, so its label reads 80% exactly when it turns amber", () => {
    expect(windowReading({ ...FIVE_HOUR, usedPercent: 79.6 }, NOON)).toMatchObject({
      label: "79%",
      high: false,
    });
    expect(windowReading({ ...FIVE_HOUR, usedPercent: 80 }, NOON)).toMatchObject({
      label: "80%",
      high: true,
    });
  });

  it("words a limit, a warning, a login without limits, and nothing to say", () => {
    expect(
      quotaWords(quota({ status: "limited", limitedUntil: "2026-10-13T13:00:00.000Z" }), NOON),
    ).toEqual({ level: "limited", words: "limited for 1h 0m", tone: "text-red-300" });
    expect(quotaWords(quota({ status: "limited" }), NOON).words).toBe("limited");
    expect(quotaWords(quota({ windows: [{ ...FIVE_HOUR, usedPercent: 90 }] }), NOON)).toEqual({
      level: "warning",
      words: "near a limit",
      tone: "text-amber-300",
    });
    expect(quotaWords(quota({ status: "none" }), NOON).words).toBe("no plan limits reported");
    expect(quotaWords(quota({ windows: [FIVE_HOUR] }), NOON).words).toBe("");
  });

  it("puts a citizen's quota on one runner in a line", () => {
    expect(quotaLine(undefined, NOON)).toBe("unknown");
    expect(
      quotaLine(
        quota({
          windows: [
            FIVE_HOUR,
            { ...FIVE_HOUR, key: "seven_day", minutes: 10_080, usedPercent: 85 },
          ],
        }),
        NOON,
      ),
    ).toBe("5h 35% · 7d 85% · near a limit");
    expect(quotaLine(quota({ status: "limited", limitedUntil: null }), NOON)).toBe("limited");
    expect(quotaLine(quota(), NOON)).toBe("no windows reported");
  });

  it("words and lines a citizen's quota by its model's pool, as its turns are held", () => {
    // Antigravity's read with its third-party pool spent until 15:50, which warns for the login.
    const spent = quota({
      source: "read",
      status: "warning",
      windows: [
        agyWindow("gemini-weekly", "Gemini Models", 10_080, 12),
        agyWindow("gemini-5h", "Gemini Models", 300, 30),
        agyWindow("3p-weekly", "Claude and GPT models", 10_080, 50),
        agyWindow("3p-5h", "Claude and GPT models", 300, 100),
      ],
      pools: [agyPool("gemini", null), agyPool("3p", "2026-10-13T15:50:00.000Z")],
    });
    // The CLI as a whole, as the runners view reads it, is near a limit.
    expect(quotaWords(spent, NOON).words).toBe("near a limit");
    expect(quotaWords(spent, NOON, "3p")).toEqual({
      level: "limited",
      words: "limited for 3h 50m",
      tone: "text-red-300",
    });
    expect(quotaLine(spent, NOON, "3p")).toBe("limited for 3h 50m");
    expect(quotaWords(spent, NOON, "gemini")).toEqual({
      level: "ok",
      words: "",
      tone: "text-fg-muted",
    });
    expect(quotaLine(spent, NOON, "gemini")).toBe("7d gemini models 12% · 5h gemini models 30%");
    // A pool spent with no reset reads as limited without a time, as long as it holds.
    const unknown = quota({
      status: "warning",
      pools: [{ key: "3p", limited: true, observedAt: "2026-10-13T11:55:00.000Z" }],
    });
    expect(quotaWords(unknown, NOON, "3p").words).toBe("limited");
    expect(quotaWords(unknown, NOON + 25 * 60_000, "3p").words).toBe("near a limit");
    // While the login and the pool both hold, the later end does.
    const both = quota({
      ...spent,
      status: "limited",
      limitedUntil: "2026-10-13T13:00:00.000Z",
    });
    expect(quotaWords(both, NOON, "3p").words).toBe("limited for 3h 50m");
    expect(quotaWords(both, NOON, "gemini").words).toBe("limited for 1h 0m");
    expect(quotaWords(both, NOON).words).toBe("limited for 1h 0m");
  });
});

// The iOS app's port (`Quota.swift` in BoardKit) runs the same table, so both read a plan alike.
describe("the quota case table", () => {
  const TONES: Record<string, string> = {
    "text-fg-muted": "muted",
    "text-amber-300": "amber",
    "text-red-300": "red",
  };
  const state = z.object({ words: z.string(), detail: z.string(), tone: z.string() });
  const table = z
    .object({
      now: z.string(),
      quotas: z
        .object({
          name: z.string(),
          quota: CliQuotaSchema,
          level: z.string(),
          words: z.string(),
          wordsTone: z.string(),
          stale: z.boolean(),
          balance: z.string().nullable(),
          windows: z.unknown().array(),
          state,
        })
        .array(),
      rows: z
        .object({
          name: z.string(),
          runners: RunnerSchema.array(),
          rows: z
            .object({
              cli: z.string(),
              runners: z.string().array(),
              connected: z.boolean(),
              reported: z.boolean(),
              state,
            })
            .array(),
        })
        .array(),
      until: z.object({ ms: z.number(), text: z.string() }).array(),
      span: z.object({ ms: z.number(), text: z.string() }).array(),
      ago: z.object({ at: z.string(), text: z.string() }).array(),
    })
    .parse(JSON.parse(quotaCases));
  const now = Date.parse(table.now);

  it("reads every plan as the table says", () => {
    expect(table.quotas.length).toBeGreaterThan(25);
    expect(
      table.quotas.map((each) => {
        const words = quotaWords(each.quota, now);
        const row = quotaRowState(
          { cli: "claude", runners: ["pod"], quota: each.quota, connected: true },
          now,
          false,
          undefined,
        );
        return {
          name: each.name,
          level: words.level,
          words: words.words,
          wordsTone: TONES[words.tone],
          stale: quotaStale(each.quota, now),
          balance: quotaBalance(each.quota),
          windows: each.quota.windows.map((window) => ({
            ...windowReading(window, now),
            tone: meterTone(each.quota, window, now),
          })),
          state: { words: row.words, detail: row.detail, tone: TONES[row.tone] },
        };
      }),
    ).toEqual(table.quotas.map(({ quota: _quota, ...each }) => each));
  });

  it("groups runners' numbers into rows as the table says", () => {
    expect(
      table.rows.map((each) => ({
        name: each.name,
        rows: quotaRows(each.runners).map((row) => {
          const said = quotaRowState(row, now, false, undefined);
          return {
            cli: row.cli,
            runners: row.runners,
            connected: row.connected,
            reported: row.quota !== undefined,
            state: { words: said.words, detail: said.detail, tone: TONES[said.tone] },
          };
        }),
      })),
    ).toEqual(table.rows.map(({ runners: _runners, ...each }) => each));
  });

  it("says spans of time as the table says", () => {
    expect(table.until.map((each) => until(each.ms))).toEqual(table.until.map((each) => each.text));
    expect(table.span.map((each) => span(each.ms))).toEqual(table.span.map((each) => each.text));
    expect(table.ago.map((each) => ago(each.at, now))).toEqual(table.ago.map((each) => each.text));
  });
});
