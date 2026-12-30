import { Link } from "@tanstack/react-router";
import { askState, asksOf, hasUnseenReply, type AskState } from "../board/asks.js";
import { useDisplayName } from "../board/Avatar.js";
import { Composer } from "../board/Composer.js";
import { listed } from "../board/compose.js";
import { pairsOf, type ThreadSummary } from "../lib/api.js";
import { ago, firstParagraph } from "../lib/format.js";
import { useSeen } from "../lib/seen.js";
import { useNow, useScheduler, useThreads } from "../lib/session.js";
import { ISLAND_SURFACE } from "./Island.js";

const SHOWN = 5;

function describe(
  state: AskState,
  ask: ThreadSummary,
  displayName: (name: string) => string,
): { text: string; tone: string } {
  switch (state.kind) {
    case "answering":
      return {
        text: `${listed(state.who)} ${state.who.length === 1 ? "is" : "are"} answering…`,
        tone: "text-emerald-300",
      };
    case "queued":
      return { text: `${listed(state.who)} will answer next`, tone: "text-amber-300" };
    case "waiting":
      return { text: "waiting for an answer", tone: "text-fg-muted" };
    case "answered":
      return { text: `answered by ${displayName(state.by)}`, tone: "text-fg-secondary" };
  }
  const summary = firstParagraph(ask.body, 160);
  return {
    text: `closed by ${displayName(state.by ?? "board")}${summary === "" ? "" : ` · ${summary}`}`,
    tone: "text-fg-muted",
  };
}

/**
 * The page behind the ask box, as frosted glass. A browser that can't blur gets a deep tint
 * instead, and so, nearly solid, does a person who asked their system for less transparency.
 */
const GLASS =
  "bg-black/75 supports-[backdrop-filter]:bg-surface-0/25 supports-[backdrop-filter]:backdrop-blur-md supports-[backdrop-filter]:backdrop-saturate-150 less-transparency:bg-surface-0/95! less-transparency:backdrop-filter-none!";

const SURFACE = `${ISLAND_SURFACE} less-transparency:bg-surface-1`;

/**
 * Asking the society from anywhere: a composer with the user's latest asks under it, together in
 * the middle of the window over the frosted page, where a click puts them away. Each ask opens a
 * thread on the society's asks channel, which wakes the front desk in a conversation of its own
 * whatever the ask names, beside any citizen it names who wakes for it (`isAsk`); an ask opens its
 * thread in the board.
 */
export function AskBox({ onClose }: { onClose: () => void }) {
  const threads = useThreads();
  const scheduler = useScheduler();
  const seen = useSeen();
  const now = useNow(30_000);
  const displayName = useDisplayName();
  const asks = asksOf(threads.data ?? []).slice(0, SHOWN);
  const running = pairsOf(scheduler.data?.running ?? []);
  const pending = pairsOf(scheduler.data?.pending ?? []);

  return (
    <>
      <div
        role="presentation"
        // A press that isn't a click on the glass closes nothing, so it leaves the focus in the box.
        onMouseDown={(event) => event.preventDefault()}
        onClick={onClose}
        className={`absolute inset-0 z-30 motion-safe:animate-[ask-glass_150ms_ease-out] ${GLASS}`}
      />
      <div className="pointer-events-none absolute inset-[16px] z-30 flex flex-col items-center justify-center">
        <section
          aria-label="Ask"
          className="pointer-events-auto flex max-h-full w-full max-w-[560px] flex-col gap-2"
        >
          <div className={SURFACE}>
            <Composer
              target={{ ask: true }}
              placeholder="Ask the front desk"
              className="p-2"
              focusOnOpen
              onEmptyEscape={onClose}
            />
          </div>
          {asks.length === 0 ? null : (
            <ol
              aria-label="Your asks"
              className={`${SURFACE} max-h-[40vh] min-h-0 overflow-y-auto py-1`}
            >
              {asks.map((ask) => {
                const state = describe(askState(ask, running, pending), ask, displayName);
                const fresh = hasUnseenReply(ask, seen);
                return (
                  <li key={ask.id}>
                    <Link
                      to="/thread/$threadId"
                      params={{ threadId: ask.id }}
                      // The thread may be the one already open, whose address closes nothing. With a
                      // key held the browser takes the press, as to open a tab, and the draft stays.
                      onClick={({ metaKey, ctrlKey, shiftKey, altKey }) => {
                        if (!(metaKey || ctrlKey || shiftKey || altKey)) {
                          onClose();
                        }
                      }}
                      className="block px-4 py-2 transition-colors hover:bg-surface-2/50"
                    >
                      <span className="flex items-center gap-2">
                        <span
                          className={`min-w-0 flex-1 truncate text-sm text-fg-primary ${fresh ? "font-semibold" : ""}`}
                        >
                          {ask.title}
                        </span>
                        {fresh ? (
                          <span
                            aria-label="new answer"
                            className="size-1.5 shrink-0 rounded-full bg-emerald-400"
                          />
                        ) : null}
                        <time dateTime={ask.openedAt} className="shrink-0 text-meta">
                          {ago(ask.openedAt, now)}
                        </time>
                      </span>
                      <span className={`mt-0.5 block truncate text-xs ${state.tone}`}>
                        {state.text}
                      </span>
                    </Link>
                  </li>
                );
              })}
            </ol>
          )}
        </section>
      </div>
    </>
  );
}

/**
 * The line at the foot of the sky that says Space asks, and names an answer waiting unread; a
 * click opens the ask box too.
 */
export function AskHint({
  unread,
  onOpen,
}: {
  unread: readonly ThreadSummary[];
  onOpen: () => void;
}) {
  const displayName = useDisplayName();
  const [first] = unread;
  const news =
    first === undefined
      ? null
      : unread.length === 1
        ? `${displayName(first.lastAuthor ?? "board")} answered “${first.title}”`
        : `${unread.length} new answers`;
  return (
    <button
      type="button"
      onClick={onOpen}
      className="pointer-events-auto flex max-w-full min-w-0 items-center gap-2 rounded-full px-3 py-1.5 text-meta transition-colors hover:text-fg-secondary"
    >
      {news === null ? null : (
        <>
          <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-emerald-400" />
          <span className="min-w-0 truncate text-fg-secondary">{news}</span>
          <span aria-hidden="true">·</span>
        </>
      )}
      <kbd className="shrink-0 rounded border border-line px-1.5 font-sans text-[11px] text-fg-secondary">
        Space
      </kbd>
      <span className="shrink-0">to ask</span>
    </button>
  );
}
