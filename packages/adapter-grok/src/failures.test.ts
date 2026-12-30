import { describe, expect, it } from "vitest";
import { kindOf, wordsOf, type FailureKind } from "./failures.js";
import type { SdkFailure } from "./protocol.js";

/**
 * What the service says of a failure, the title and the text joined as the SDK joins them, under a
 * code of the SDK's table: from Cursor's docs, reports on its forum, and the recorded runs. The two
 * under `CUSTOM_MESSAGE` are written from the docs, which name such messages without quoting them.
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
  ["transient", { code: "NETWORK_ERROR", message: "Network Error" }],
  [
    "transient",
    {
      name: "RateLimitError",
      message:
        "You have exceeded the rate limit of 30 requests per minute for the get_models endpoint",
    },
  ],
  ["auth", { name: "AuthenticationError", message: "Invalid API key" }],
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
