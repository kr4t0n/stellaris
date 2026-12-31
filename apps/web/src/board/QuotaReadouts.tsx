import {
  quotaPool,
  type CliKind,
  type CliQuota,
  type Member,
  type Runner,
} from "@stellaris/shared";
import { Link } from "@tanstack/react-router";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Button } from "../components/Button.js";
import { CliIcon } from "../components/CliIcon.js";
import { failureOf } from "../lib/api.js";
import { useSession } from "../lib/session.js";
import { turnRunners } from "./citizen.js";
import {
  meterTone,
  quotaBalance,
  quotaLine,
  quotaRowState,
  quotaRows,
  quotaStale,
  readsQuota,
  quotaWords,
  windowReading,
} from "./quota.js";

const FILL: Record<CliKind, string> = {
  claude: "bg-claude",
  codex: "bg-codex",
  antigravity: "bg-antigravity",
  grok: "bg-grok",
};

/**
 * Each window of a CLI's quota as a meter: how full, and when it starts afresh. A window used up,
 * or the one a limit names while it holds, is red; one near full is amber. Its columns are the
 * panel's, so every row's bars start where the others' do, whatever its windows are called.
 */
function Windows({ cli, quota, now }: { cli: CliKind; quota: CliQuota; now: number }) {
  return (
    <ul className="col-span-full mt-1 grid grid-cols-subgrid gap-y-0.5 pl-6">
      {quota.windows.map((window) => {
        const reading = windowReading(window, now);
        const tone = meterTone(quota, window, now);
        const fill = tone === "limit" ? "bg-red-400" : tone === "high" ? "bg-amber-400" : FILL[cli];
        return (
          <li
            key={window.key}
            className="col-span-full grid grid-cols-subgrid items-center text-xs"
          >
            <span className="text-fg-secondary">{reading.name}</span>
            {/* The bar draws the percent the next cell says in words. */}
            <span aria-hidden="true" className="h-1.5 overflow-hidden rounded-full bg-surface-2">
              <span
                className={`block h-full rounded-full ${fill}`}
                style={{ width: `${reading.percent ?? 0}%` }}
              />
            </span>
            <span className="text-right text-fg-secondary tabular-nums">{reading.label}</span>
            <span
              className="truncate text-fg-muted"
              title={window.resetsAt === null ? undefined : window.resetsAt}
            >
              {reading.reset}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

/**
 * Each runner's CLI logins and what they last reported of their plans: a meter per window, the
 * plan, any balance, and how old the numbers are. Runners reporting the same numbers share a row.
 * Numbers never reported, or older than a quarter of an hour, are read once when the view opens,
 * from connected runners; Read again reads them all. A read asks the CLI without a turn.
 */
export function PlanQuota({ runners, now }: { runners: readonly Runner[]; now: number }) {
  const { api } = useSession();
  const client = useQueryClient();
  const [reading, setReading] = useState<ReadonlySet<string>>(new Set());
  const [failed, setFailed] = useState<ReadonlyMap<string, string>>(new Map());
  const asked = useRef(new Set<string>());

  // One mutation for every read: its callbacks run for each, so each runner's CLI keeps its own
  // state, and its `mutate` stays the same function from render to render.
  const { mutate: read } = useMutation({
    mutationFn: ({ runner, cli }: { runner: string; cli: CliKind }) => api.readQuota(runner, cli),
    onMutate: ({ runner, cli }) => {
      setReading((previous) => new Set(previous).add(`${runner}/${cli}`));
    },
    onSuccess: (_quota, { runner, cli }) => {
      setFailed((previous) => {
        const next = new Map(previous);
        next.delete(`${runner}/${cli}`);
        return next;
      });
    },
    onError: (error, { runner, cli }) => {
      setFailed((previous) => new Map(previous).set(`${runner}/${cli}`, failureOf(error)));
    },
    onSettled: (_quota, _error, { runner, cli }) => {
      setReading((previous) => {
        const next = new Set(previous);
        next.delete(`${runner}/${cli}`);
        return next;
      });
      void client.invalidateQueries({ queryKey: ["runners"] });
    },
  });

  // Each runner's CLIs are asked once per visit, when the numbers are missing or old.
  useEffect(() => {
    for (const runner of runners) {
      if (runner.status !== "connected") {
        continue;
      }
      for (const cli of runner.clis.filter(readsQuota)) {
        const key = `${runner.name}/${cli}`;
        if (asked.current.has(key) || !quotaStale(runner.quotas?.[cli], Date.now())) {
          continue;
        }
        asked.current.add(key);
        read({ runner: runner.name, cli });
      }
    }
  }, [runners, read]);

  const readable = runners
    .filter((runner) => runner.status === "connected")
    .flatMap((runner) =>
      runner.clis.filter(readsQuota).map((cli) => ({ runner: runner.name, cli })),
    );
  const rows = quotaRows(runners);
  if (rows.length === 0) {
    return null;
  }
  return (
    <section aria-label="Plan quota" className="mt-3 border-t border-line pt-3">
      <div className="flex items-center gap-2 px-2">
        <h2 className="flex-1 text-section text-fg-primary">Plan quota</h2>
        {/* Pulled right by its own padding, so its words end where the rows' right column does. */}
        <Button
          className="-mr-3"
          disabled={readable.length === 0 || reading.size > 0}
          onClick={() => {
            for (const each of readable) {
              read(each);
            }
          }}
        >
          {reading.size > 0 ? "Reading…" : "Read again"}
        </Button>
      </div>
      {/*
        Rows are subgrids of one grid, so a window's name, bar, percent, and reset each take one
        column across every runner and CLI, as wide as its widest cell: a model's weekly window,
        named by the CLI, widens the names' column for Codex's rows too.
      */}
      <ul
        aria-label="Quota by runner"
        className="mt-1.5 grid grid-cols-[auto_minmax(3rem,7rem)_auto_minmax(0,1fr)] gap-x-2 gap-y-1"
      >
        {rows.map((row) => {
          const first = row.runners[0] ?? "";
          const key = `${first}/${row.cli}`;
          const state = quotaRowState(row, now, reading.has(key), failed.get(key));
          const plan = row.quota?.plan;
          const money = row.quota === undefined ? null : quotaBalance(row.quota);
          return (
            <li
              key={`${row.cli}/${first}`}
              className="col-span-full grid grid-cols-subgrid rounded-lg px-2 py-1.5"
            >
              <div className="col-span-full flex items-center gap-2 text-sm">
                <CliIcon cli={row.cli} size={13} />
                <span className="text-fg-primary">{row.runners.join(" · ")}</span>
                <span className="text-xs text-fg-muted">
                  {row.cli}
                  {plan === null || plan === undefined ? "" : ` · ${plan}`}
                  {money === null ? "" : ` · ${money}`}
                </span>
                <span className={`ml-auto text-right text-xs ${state.tone}`} title={state.detail}>
                  {state.words}
                  <span className="sr-only">, {state.detail}</span>
                </span>
              </div>
              {row.quota === undefined || row.quota.windows.length === 0 ? null : (
                <Windows cli={row.cli} quota={row.quota} now={now} />
              )}
              {row.runners.length > 1 ? (
                <p className="col-span-full pt-0.5 pl-6 text-meta">
                  Same numbers on {row.runners.join(" and ")}
                </p>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/**
 * A citizen's CLI quota on each runner its turns run on, in one line under its header, read for
 * the pool its model draws from on a CLI that meters pools apart.
 */
export function CitizenQuota({
  member,
  runners,
  placed,
  now,
}: {
  member: Member;
  runners: readonly Runner[];
  placed: ReadonlyMap<string, string>;
  now: number;
}) {
  const cli = member.cli;
  const names = turnRunners(member, placed);
  if (cli === null || names.length === 0) {
    return null;
  }
  const pool = quotaPool(cli, member.model);
  return (
    <p className="border-b border-line px-4 py-1.5 text-meta">
      <Link to="/runners" className="hover:text-fg-primary">
        {cli} quota
      </Link>
      {names.map((name) => {
        const quota = runners.find((runner) => runner.name === name)?.quotas?.[cli];
        const tone = quota === undefined ? "" : quotaWords(quota, now, pool).tone;
        return (
          <span key={name}>
            {" · "}
            {name}{" "}
            <span
              className={tone}
              title={quota === undefined ? "nothing reported yet" : `as of ${quota.observedAt}`}
            >
              {quotaLine(quota, now, pool)}
            </span>
          </span>
        );
      })}
    </p>
  );
}

/**
 * A mark beside a citizen's CLI when its quota, read for its model's pool as the line reads it, is
 * near or at its limit on a runner its turns use.
 */
export function QuotaMark({
  member,
  runners,
  placed,
  now,
}: {
  member: Member;
  runners: readonly Runner[];
  placed: ReadonlyMap<string, string>;
  now: number;
}) {
  const cli = member.cli;
  if (cli === null) {
    return null;
  }
  const pool = quotaPool(cli, member.model);
  const marks = turnRunners(member, placed).flatMap((name) => {
    const quota = runners.find((runner) => runner.name === name)?.quotas?.[cli];
    if (quota === undefined) {
      return [];
    }
    const { level, words } = quotaWords(quota, now, pool);
    return level === "limited" || level === "warning" ? [{ name, level, words }] : [];
  });
  if (marks.length === 0) {
    return null;
  }
  const limited = marks.some((mark) => mark.level === "limited");
  const said = marks.map((mark) => `${cli} ${mark.words} on ${mark.name}`).join("; ");
  return (
    <span
      title={said}
      className={`absolute -top-0.5 -right-0.5 size-1.5 rounded-full ${limited ? "bg-red-400" : "bg-amber-400"}`}
    >
      <span className="sr-only">, {said}</span>
    </span>
  );
}
