import {
  QUOTA_WARNING_PERCENT,
  limitHold,
  quotaLevel,
  sameQuotaNumbers,
  windowCounts,
  windowCurrent,
  windowName,
  type CliKind,
  type CliQuota,
  type QuotaLevel,
  type QuotaWindow,
  type Runner,
} from "@stellaris/shared";
import { ago } from "../lib/format.js";

/** Numbers older than this are read again when the runners view opens. */
export const QUOTA_STALE_MS = 15 * 60_000;

/** Whether a CLI's quota on a runner wants reading again: never reported, or reported long ago. */
export function quotaStale(quota: CliQuota | undefined, now: number): boolean {
  return quota === undefined || now - Date.parse(quota.observedAt) >= QUOTA_STALE_MS;
}

/** Whether a CLI's quota can be asked for apart from a turn; Grok Build's SDK has no such answer. */
export function readsQuota(cli: CliKind): boolean {
  return cli !== "grok";
}

/**
 * One CLI login's quota as the runners view lists it. Runners whose reports show the same numbers
 * share a row, the first runner's report shown, since two logins rarely match to the minute and
 * percent; the board never reads whose login it is.
 */
export interface QuotaRow {
  readonly cli: CliKind;
  readonly runners: string[];
  readonly quota: CliQuota | undefined;
  /** Whether the first runner is connected, so its CLI can be asked. */
  readonly connected: boolean;
}

export function quotaRows(runners: readonly Runner[]): QuotaRow[] {
  const rows: QuotaRow[] = [];
  for (const runner of runners) {
    for (const cli of runner.clis) {
      const quota = runner.quotas?.[cli];
      const same =
        quota === undefined
          ? undefined
          : rows.find(
              (row) =>
                row.cli === cli && row.quota !== undefined && sameQuotaNumbers(row.quota, quota),
            );
      if (same === undefined) {
        rows.push({ cli, runners: [runner.name], quota, connected: runner.status === "connected" });
      } else {
        same.runners.push(runner.name);
      }
    }
  }
  return rows;
}

/** A time to come as "42m", "4h 12m", or "3d 6h". */
export function until(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) {
    return `${minutes}m`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return `${hours}h ${minutes % 60}m`;
  }
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

/** One window as a meter reads it: its name, how full, and when it starts afresh. */
export interface WindowReading {
  readonly name: string;
  /** Percent used, 0 to 100 for the bar, or null when unknown or reset since it was read. */
  readonly percent: number | null;
  readonly label: string;
  readonly reset: string;
  readonly high: boolean;
}

/**
 * One window's meter. The percent is shown rounded down, so a label reads 80% exactly when the
 * window is at `QUOTA_WARNING_PERCENT`, where it turns amber, as `quotaLevel` counts it.
 */
export function windowReading(window: QuotaWindow, now: number): WindowReading {
  const name = windowName(window);
  const current = windowCurrent(window, new Date(now));
  if (!current) {
    return { name, percent: null, label: "reset", reset: "reset since read", high: false };
  }
  const used = window.usedPercent;
  return {
    name,
    percent: used === null ? null : Math.min(100, used),
    label: used === null ? "?" : `${Math.floor(used)}%`,
    reset: window.resetsAt === null ? "" : `resets in ${until(Date.parse(window.resetsAt) - now)}`,
    high: used !== null && used >= QUOTA_WARNING_PERCENT,
  };
}

/**
 * What a quota says as a whole, in words, and the tone it reads in: for the CLI, or for a citizen
 * whose model draws from `pool` (`quotaPool`), limited for as long as its turns are held.
 */
export function quotaWords(
  quota: CliQuota,
  now: number,
  pool: string | null = null,
): { readonly level: QuotaLevel; readonly words: string; readonly tone: string } {
  const level = quotaLevel(quota, new Date(now), pool);
  if (level === "limited") {
    const hold = pool === null ? null : limitHold(quota, new Date(now), pool);
    const end = hold === null ? quota.limitedUntil : hold.known ? hold.until : null;
    return {
      level,
      words: end === null ? "limited" : `limited for ${until(Date.parse(end) - now)}`,
      tone: "text-red-300",
    };
  }
  if (level === "warning") {
    return { level, words: "near a limit", tone: "text-amber-300" };
  }
  return {
    level,
    words: level === "none" ? "no plan limits reported" : "",
    tone: "text-fg-muted",
  };
}

/**
 * What colours a window's bar: `limit` for a window used up, or the one a limit names while it
 * holds; `high` for one near full (`windowReading`'s `high`); null for the CLI's own colour.
 */
export function meterTone(
  quota: CliQuota,
  window: QuotaWindow,
  now: number,
): "limit" | "high" | null {
  const binding = quotaWords(quota, now).level === "limited" ? quota.limitedBy : null;
  const reading = windowReading(window, now);
  return window.key === binding || (reading.percent ?? 0) >= 100
    ? "limit"
    : reading.high
      ? "high"
      : null;
}

/** Codex's credits, or Claude's extra usage in its currency's minor units, when the plan has them. */
export function quotaBalance(quota: CliQuota): string | null {
  if (quota.credits !== null) {
    if (quota.credits.unlimited) {
      return "unlimited credits";
    }
    const amount = Number(quota.credits.balance);
    return quota.credits.balance === null || Number.isNaN(amount)
      ? null
      : `credits ${amount.toLocaleString("en")}`;
  }
  const extra = quota.extraUsage;
  if (extra === null || !extra.enabled || extra.usedCredits === null) {
    return null;
  }
  const money = (minor: number): string =>
    `${(minor / 100).toFixed(2)}${extra.currency === null ? "" : ` ${extra.currency}`}`;
  return `extra usage ${money(extra.usedCredits)}${extra.monthlyLimit === null ? "" : ` of ${money(extra.monthlyLimit)}`}`;
}

/** Why a row says what it says on the right: a read under way or failed, a limit, or its age. */
export function quotaRowState(
  row: QuotaRow,
  now: number,
  reading: boolean,
  failure: string | undefined,
): { words: string; detail: string; tone: string } {
  if (reading) {
    return { words: "reading…", detail: "asking the CLI on the runner", tone: "text-fg-muted" };
  }
  const quota = row.quota;
  if (failure !== undefined && quota === undefined) {
    return {
      words: failure.includes("upgrade it") ? "runner too old to read" : "read failed",
      detail: failure,
      tone: "text-amber-300",
    };
  }
  if (quota === undefined) {
    return row.connected
      ? { words: "unknown", detail: "nothing reported yet", tone: "text-fg-muted" }
      : {
          words: "unknown",
          detail: "nothing reported yet, and the runner is away",
          tone: "text-fg-muted",
        };
  }
  const { words, tone } = quotaWords(quota, now);
  const age = `as of ${ago(quota.observedAt, now)}`;
  const from = quota.source === "read" ? "read on request" : "reported by a turn";
  return {
    words: words === "" ? age : `${words} · ${age}`,
    detail: `${from} at ${quota.observedAt}${failure === undefined ? "" : `; the last read failed: ${failure}`}`,
    tone: quotaStale(quota, now) && words === "" ? "text-fg-muted" : tone,
  };
}

/**
 * A CLI's quota on one runner in a line, as a citizen's view shows it: the windows of the login and
 * of the citizen's own pool, when its model draws from one.
 */
export function quotaLine(
  quota: CliQuota | undefined,
  now: number,
  pool: string | null = null,
): string {
  if (quota === undefined) {
    return "unknown";
  }
  const { level, words } = quotaWords(quota, now, pool);
  if (level === "limited" || level === "none") {
    return words;
  }
  const windows = quota.windows
    .filter((window) => windowCounts(quota, window, pool))
    .map((window) => windowReading(window, now))
    .map((reading) => `${reading.name} ${reading.label}`);
  return [...windows, ...(words === "" ? [] : [words])].join(" · ") || "no windows reported";
}
