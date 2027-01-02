import { describe, expect, it } from "vitest";
import { kindOf, wordsOf, type FailureKind } from "./failures.js";
import type { SdkFailure } from "./protocol.js";

/**
 * What the service says of a failure, the title and the text joined as the SDK joins them, under a
 * code of the SDK's table: from Cursor's docs, reports on its forum, the recorded runs, and what the
 * real SDK reported of a local server. Where a source gives only the words or only the code, the
 * other is made up to go with it.
 */
const SAID: readonly (readonly [FailureKind, SdkFailure])[] = [
  ["limit", { code: "PRO_USER_USAGE_LIMIT", message: "You've hit your usage limit" }],
  ["limit", { name: "RateLimitError", message: "Usage limit exceeded" }],
  ["limit", { code: "resource_exhausted", message: "Your on-demand usage limit was reached." }],
  ["limit", { code: "CUSTOM_MESSAGE", message: "You have reached your monthly limit" }],
  ["limit", { code: "CUSTOM_MESSAGE", message: "Buy credits to continue" }],
  [
    "limit",
    {
      code: "RATE_LIMITED_CHANGEABLE",
      message:
        "Cursor Subscription Required Agent and Edit rely on custom models that require a paid subscription.",
    },
  ],
  [
    "limit",
    {
      code: "RATE_LIMITED",
      message:
        "Increase limits for faster responses Claude Opus 4.5 is not available in the slow pool. Please switch to Auto.",
    },
  ],
  [
    "limit",
    {
      code: "resource_exhausted",
      message:
        "Increase limits for faster responses You're out of usage. Switch to Auto, or ask your admin to increase your limit to continue.",
    },
  ],
  ["limit", { code: "GENERIC_RATE_LIMIT_EXCEEDED", message: "Rate limit exceeded" }],
  [
    "limit",
    {
      code: "PRO_USER_ONLY",
      message:
        "Request Allowed for Pro Users Only. Agent and Edit rely on custom models that require a Pro or Business subscription.",
    },
  ],
  ["limit", { code: "FREE_TIER_UPGRADE_REQUIRED", message: "Upgrade required" }],
  // Said of a plan used up and of a model at capacity alike, so it is tried again.
  ["transient", { code: "resource_exhausted", message: "Error" }],
  [
    "transient",
    {
      code: "RESOURCE_EXHAUSTED",
      message:
        "High Load We're experiencing high demand for Composer 2.5 right now. Please switch to Auto, another model, or try again in a few moments.",
    },
  ],
  [
    "transient",
    {
      code: "OPENAI",
      message:
        "Unable to reach the model provider We're having trouble connecting to the model provider. This might be temporary - please try again in a moment.",
    },
  ],
  ["transient", { code: "PROVIDER_ERROR", message: "Provider Error" }],
  ["transient", { code: "RATE_LIMITED", message: "Rate limited" }],
  ["transient", { code: "NETWORK_ERROR", message: "Network Error" }],
  // A connection cut each time the SDK tried it, one that went silent, and the HTTP statuses that
  // pass.
  ["transient", { code: "aborted", message: "aborted" }],
  [
    "transient",
    {
      code: "canceled",
      message: "the stall detector cut the stream: no activity for 30000 ms",
    },
  ],
  ["transient", { code: "ABORT_ERR", message: "This operation was aborted" }],
  ["transient", { code: "unknown", message: "HTTP 500" }],
  ["transient", { code: "unknown", message: "HTTP 408" }],
  ["transient", { code: "unavailable", message: "HTTP 429" }],
  [
    "transient",
    {
      name: "RateLimitError",
      message:
        "You have exceeded the rate limit of 30 requests per minute for the get_models endpoint",
    },
  ],
  ["auth", { name: "AuthenticationError", message: "Invalid API key" }],
  // The other 4xx, of the prompt and of the sign-in.
  ["other", { code: "internal", message: "HTTP 400" }],
  ["other", { code: "unknown", message: "HTTP 402" }],
  ["other", { code: "unknown", message: "HTTP 413" }],
  ["other", { code: "unknown", message: "API key exchange failed with status 403: Forbidden" }],
  // Of the model list and the sign-in check, with the status the process puts before the words.
  ["other", { name: "ConfigurationError", code: "unknown", message: "HTTP 400: [unknown] {}" }],
  ["other", { name: "UnknownAgentError", code: "unknown", message: "HTTP 403: [unknown] {}" }],
  ["transient", { name: "UnknownAgentError", code: "unknown", message: "HTTP 408: [unknown] {}" }],
  ["transient", { name: "RateLimitError", code: "unknown", message: "HTTP 429: {}" }],
  ["transient", { name: "NetworkError", code: "unknown", message: "HTTP 503: [unknown] {}" }],
  ["auth", { name: "AuthenticationError", code: "unknown", message: "HTTP 401: {}" }],
  ["other", { code: "OPENAI", message: "Request blocked" }],
  ["other", { name: "ConfigurationError", message: "Bad model name" }],
];

describe("what a failure of the service means for the turns that follow", () => {
  it.each(SAID)("is %s for %o", (kind, failure) => {
    expect(kindOf(failure)).toBe(kind);
  });

  it("puts a limit and a sign-in in words the board reads its reason from", () => {
    expect(wordsOf({ code: "RATE_LIMITED_CHANGEABLE", message: "Subscribe." })).toBe(
      "usage limit reached: Subscribe.",
    );
    expect(wordsOf({ code: "BAD_API_KEY", message: "No." })).toBe(
      "Not logged in to Grok Build: No.",
    );
    expect(wordsOf({ code: "PROVIDER_ERROR", message: "Provider Error" })).toBe("Provider Error");
  });
});
