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
 * The service's codes for a plan or a spending limit used up. They come from the SDK's own table of
 * codes; no run has met one, so its words are unknown.
 */
const LIMIT_CODES = new Set([
  "FREE_USER_USAGE_LIMIT",
  "PRO_USER_USAGE_LIMIT",
  "FREE_USER_RATE_LIMIT_EXCEEDED",
  "PRO_USER_RATE_LIMIT_EXCEEDED",
  "USAGE_PRICING_REQUIRED",
  "USAGE_PRICING_REQUIRED_CHANGEABLE",
]);

/** The words of a limit that comes under a code of requests too close together. */
const LIMIT_WORDS = /\b(?:usage|spend(?:ing)?) limit\b/i;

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
  "GENERIC_RATE_LIMIT_EXCEEDED",
  "OPENAI_RATE_LIMIT_EXCEEDED",
  "API_KEY_RATE_LIMIT",
  "RATE_LIMITED",
  "RATE_LIMITED_CHANGEABLE",
  // The service, or the way to it.
  "unavailable",
  "deadline_exceeded",
  "internal",
  "TIMEOUT",
  "connection_stalled",
]);

export function kindOf(failure: SdkFailure): FailureKind {
  const code = failure.code ?? "";
  if (LIMIT_CODES.has(code) || LIMIT_WORDS.test(failure.message)) {
    return "limit";
  }
  if (AUTH_CODES.has(code) || failure.name === "AuthenticationError") {
    return "auth";
  }
  if (
    TRANSIENT_CODES.has(code) ||
    failure.name === "NetworkError" ||
    failure.name === "RateLimitError"
  ) {
    return "transient";
  }
  return "other";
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
