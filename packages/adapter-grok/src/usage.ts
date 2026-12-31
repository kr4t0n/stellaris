import { addUsage, type Usage } from "@stellaris/shared";
import { ZERO_USAGE } from "@stellaris/runner-core";
import type { SdkTokens, SessionRecord } from "./protocol.js";

/** What a session has used and cost since it began. */
export interface SessionTotal {
  readonly usage: Usage;
  readonly costUsd: number;
}

/** What one turn used and cost, and the session's total after it where that is known. */
export interface TurnUse {
  readonly usage: Usage;
  readonly costUsd: number;
  readonly total?: SessionTotal | undefined;
}

export const NOTHING_USED: SessionTotal = { usage: ZERO_USAGE, costUsd: 0 };

/** The SDK's counts as the board's, whose input leaves out the tokens the cache gave and took. */
export function usageOf(tokens: SdkTokens): Usage {
  const rest = tokens.outputTokens + tokens.cacheReadTokens + tokens.cacheWriteTokens;
  return {
    inputTokens: Math.max(0, tokens.totalTokens - rest),
    outputTokens: tokens.outputTokens,
    cacheReadTokens: tokens.cacheReadTokens,
    cacheWriteTokens: tokens.cacheWriteTokens,
  };
}

/** The record as a total; a cost the service has not said yet stays what it was. */
export function totalOf(record: SessionRecord, before: SessionTotal): SessionTotal {
  return {
    usage: usageOf(record.usage),
    costUsd: record.chargedCents === undefined ? before.costUsd : record.chargedCents / 100,
  };
}

function each(a: Usage, b: Usage, of: (a: number, b: number) => number): Usage {
  return {
    inputTokens: of(a.inputTokens, b.inputTokens),
    outputTokens: of(a.outputTokens, b.outputTokens),
    cacheReadTokens: of(a.cacheReadTokens, b.cacheReadTokens),
    cacheWriteTokens: of(a.cacheWriteTokens, b.cacheWriteTokens),
  };
}

function tokensIn(usage: Usage): number {
  return usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
}

/** Whether the record already holds a turn whose own requests came to `ran`. */
export function holds(record: SessionTotal, before: SessionTotal, ran: Usage): boolean {
  return tokensIn(record.usage) >= tokensIn(before.usage) + tokensIn(ran);
}

/**
 * What a turn used and cost, and the session's total after it. The service's record is the one
 * count that holds sub-agents, and it can lag behind the turn. So a turn is what the record grew by
 * since the last one, and where the record holds less than the turn's own requests, as when it
 * lags or could not be read, those requests: what the record adds later counts in a later turn.
 */
export function turnUsage(
  record: SessionTotal | undefined,
  before: SessionTotal,
  ran: Usage,
): TurnUse {
  const costUsd = record === undefined ? before.costUsd : Math.max(before.costUsd, record.costUsd);
  const usage =
    record !== undefined && holds(record, before, ran)
      ? each(record.usage, before.usage, (now, then) => Math.max(0, now - then))
      : ran;
  return {
    usage,
    costUsd: costUsd - before.costUsd,
    total: { usage: addUsage(before.usage, usage), costUsd },
  };
}
