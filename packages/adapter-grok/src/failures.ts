import type { SdkFailure } from "./protocol.js";

/** What a failure means for the turns that follow. */
export type FailureKind =
  /** The plan, or what may be spent past it, is used up. */
  | "limit"
  /** No key, or one the service refuses. */
  | "auth"
  /** The service turned the request away for now, or it never got through. */
  | "transient"
  | "other";

/**
 * The service's codes for a plan or a spending limit used up, or for a plan that is needed: those
 * the SDK answers with a call to upgrade or to pay, but `RATE_LIMITED`.
 */
const LIMIT_CODES = new Set([
  "FREE_USER_USAGE_LIMIT",
  "PRO_USER_USAGE_LIMIT",
  "FREE_USER_RATE_LIMIT_EXCEEDED",
  "PRO_USER_RATE_LIMIT_EXCEEDED",
  "GENERIC_RATE_LIMIT_EXCEEDED",
  "RATE_LIMITED_CHANGEABLE",
  "PRO_USER_ONLY",
  "FREE_TIER_UPGRADE_REQUIRED",
  "USAGE_PRICING_REQUIRED",
  "USAGE_PRICING_REQUIRED_CHANGEABLE",
]);

/** The words of a limit under any other code, as Cursor's docs and its forum quote them. */
const LIMIT_WORDS =
  /\b(?:usage|spend(?:ing)?|monthly|weekly) limits?\b|\bincrease limits\b|\bout of usage\b|\bbuy (?:more )?credits\b/i;

const AUTH_CODES = new Set([
  "unauthenticated",
  "UNAUTHORIZED",
  "NOT_LOGGED_IN",
  "AGENT_REQUIRES_LOGIN",
  "INVALID_AUTH_ID",
  "AUTH_TOKEN_NOT_FOUND",
  "AUTH_TOKEN_EXPIRED",
  "BAD_API_KEY",
  "BAD_USER_API_KEY",
]);

const TRANSIENT_CODES = new Set([
  // Requests too close together.
  "resource_exhausted",
  "RESOURCE_EXHAUSTED",
  "OPENAI_RATE_LIMIT_EXCEEDED",
  "API_KEY_RATE_LIMIT",
  // A limit of minutes too: the SDK waits one out when the service says for how long, gives up past
  // five minutes in all, and reports no more than the code. A plan used up is told by its words.
  "RATE_LIMITED",
  // The service, the model's provider, or the way to either.
  "unavailable",
  "deadline_exceeded",
  "internal",
  "TIMEOUT",
  "INTERNAL",
  "NETWORK_ERROR",
  "PROVIDER_ERROR",
  "connection_stalled",
  // A stream that was cut, or that the SDK cut once nothing came over it. A stop of ours ends the
  // turn as stopped before its failure is read.
  "aborted",
  "canceled",
  "ABORT_ERR",
  // An answer that gives no code, as an HTTP 500 or a proxy's page, which the SDK tries again too.
  "unknown",
]);

/**
 * An HTTP status that refuses the request itself, any 4xx but a timeout's and a rate limit's. The
 * SDK gives most of them the code of an answer it can't read, `unknown` or `internal`, so the
 * words tell, its own or those `child.ts` puts before them: "HTTP 402", "API key exchange failed
 * with status 403", "HTTP 403: [unknown] {}".
 */
const REFUSED_STATUS = /\b(?:HTTP|status) 4(?!08|29)\d\d\b/;

/** What the service says of a failure that passes, whatever code it comes under. */
const TRANSIENT_WORDS = /\btry again in a (?:few )?moments?\b/i;

export function kindOf(failure: SdkFailure): FailureKind {
  const code = failure.code ?? "";
  if (LIMIT_CODES.has(code) || LIMIT_WORDS.test(failure.message)) {
    return "limit";
  }
  if (AUTH_CODES.has(code) || failure.name === "AuthenticationError") {
    return "auth";
  }
  if (REFUSED_STATUS.test(failure.message)) {
    return "other";
  }
  if (
    TRANSIENT_CODES.has(code) ||
    TRANSIENT_WORDS.test(failure.message) ||
    failure.name === "NetworkError" ||
    failure.name === "RateLimitError"
  ) {
    return "transient";
  }
  return "other";
}

/**
 * SQLite's result codes for what the machine won't give it, whatever the database holds: one that
 * is busy or locked, no memory, a read-only file, an I/O error, a full disk, a file it can't open.
 */
const MACHINE_CODES = new Set([5, 6, 7, 8, 10, 13, 14]);

/**
 * Whether the SDK refused a saved session for a reason of its own, as a store that has lost what it
 * kept. A sign-in, a limit, the service out of reach or refusing the request, or the machine says
 * nothing of the session.
 */
export function refusesSession(failure: SdkFailure): boolean {
  return (
    kindOf(failure) === "other" &&
    !REFUSED_STATUS.test(failure.message) &&
    (failure.sqlite === undefined || !MACHINE_CODES.has(failure.sqlite))
  );
}

/** A failure in words the board reads its reason from: a limit's and a sign-in's in its own. */
export function wordsOf(failure: SdkFailure, kind = kindOf(failure)): string {
  const before =
    kind === "limit"
      ? "usage limit reached: "
      : kind === "auth"
        ? "Not logged in to Grok Build: "
        : "";
  return `${before}${failure.message}`;
}

/** Whether the prompt ran and its last message broke the schema it was given. */
export function brokeSchema(failure: SdkFailure | undefined): boolean {
  return (
    failure?.code === "structured_output_not_json" ||
    failure?.code === "structured_output_schema_mismatch"
  );
}
