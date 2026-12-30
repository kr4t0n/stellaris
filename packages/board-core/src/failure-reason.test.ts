import { describe, expect, it } from "vitest";
import { FAILURE_REASONS, failureReason, type FailedTurnEnd } from "./failure-reason.js";

/** A failed end that says only its error, as most ends logged before the marks did. */
function failed(error: string | null, marks: Partial<FailedTurnEnd> = {}): FailedTurnEnd {
  return { exitReason: "error", error, ...marks };
}

/**
 * The shapes of the failed turns on a live board, ids, paths, times, and runner names replaced,
 * with the CLI each came from and the reason it counts under.
 */
const SHAPES: readonly (readonly [
  "claude" | "codex" | "antigravity" | "grok",
  FailedTurnEnd,
  string,
])[] = [
  ["claude", { exitReason: "timeout", error: null }, "timeout"],
  ["codex", { exitReason: "timeout", error: null, resumeFailed: "retry" }, "timeout"],
  [
    "claude",
    failed(
      "Claude Code process exited with code 1. stderr: Error: Invalid session ID. Must be a valid UUID.",
    ),
    "resume_failed",
  ],
  [
    "claude",
    failed(
      "Claude Code process exited with code 1. stderr: No conversation found with session ID: 3f2a9c1e-0b6d-4e8a-9f7c-2d1b5a6e8c40",
    ),
    "resume_failed",
  ],
  ["codex", failed(null, { resumeFailed: "lost" }), "resume_failed"],
  [
    "claude",
    failed("Claude Code process exited with code 1", { resumeFailed: "retry" }),
    "resume_failed",
  ],
  [
    "claude",
    failed(
      "usage limit reached: API Error: Request rejected (429) · This request would exceed your account's rate limit. Please try again later.",
    ),
    "limit",
  ],
  [
    "claude",
    failed("usage limit reached: You've hit your weekly limit · resets Nov 12, 9am (UTC)"),
    "limit",
  ],
  [
    "claude",
    failed("usage limit reached: You've hit your session limit · resets 4:10pm (UTC)"),
    "limit",
  ],
  [
    "claude",
    failed(
      "Claude Code returned an error result: You've hit your session limit · resets 4:10pm (UTC)",
    ),
    "limit",
  ],
  [
    "codex",
    failed("exceeded retry limit, last status: 429 Too Many Requests", { transient: true }),
    "limit",
  ],
  ["codex", failed("exceeded retry limit, last status: 429 Too Many Requests"), "limit"],
  [
    "claude",
    failed(
      "Prompt is too long · automatic compaction failed: API Error: 499 Client Closed Request",
    ),
    "compaction",
  ],
  [
    "claude",
    failed(
      "Prompt is too long · automatic compaction failed: API Error: Request rejected (429) · This request would exceed your account's rate limit. Please try again later.",
    ),
    "compaction",
  ],
  [
    "claude",
    failed(
      "Prompt is too long · automatic compaction failed: Failed to authenticate: OAuth session expired and could not be refreshed",
    ),
    "compaction",
  ],
  [
    "codex",
    failed(
      "Error running remote compact task: Selected model is at capacity. Please try a different model.",
    ),
    "compaction",
  ],
  ["claude", failed("Prompt is too long"), "context"],
  // Codex 0.165.0's words through the adapter, for a stub answering `context_length_exceeded`.
  [
    "codex",
    failed(
      "Codex ran out of room in the model's context window. Start a new thread or clear earlier history before retrying.",
    ),
    "context",
  ],
  [
    "claude",
    failed(
      "the runner could not run the turn: TypeError: fetch failed, caused by SocketError: other side closed (UND_ERR_SOCKET)",
    ),
    "network",
  ],
  [
    "claude",
    failed(
      "the runner could not run the turn: TypeError: terminated, caused by BodyTimeoutError: Body Timeout Error (UND_ERR_BODY_TIMEOUT)",
      { transient: true },
    ),
    "network",
  ],
  [
    "claude",
    failed(
      "the runner could not run the turn: TypeError: terminated, caused by Error: read ECONNRESET",
    ),
    "network",
  ],
  [
    "codex",
    failed(
      "the runner could not run the turn: TypeError: fetch failed, caused by ConnectTimeoutError: Connect Timeout Error (attempted address: board.example:443, timeout: 10000ms)",
    ),
    "network",
  ],
  [
    "codex",
    failed(
      "the runner could not run the turn: Error: git fetch failed in /work/demo\nfatal: unable to access 'https://github.com/example/demo.git/': CONNECT tunnel failed, response 503",
    ),
    "network",
  ],
  [
    "claude",
    failed(
      "the runner could not run the turn: Error: git fetch failed in /work/demo\nfatal: unable to access 'https://github.com/example/demo.git/': gnutls_handshake() failed: The TLS connection was non-properly terminated.",
    ),
    "network",
  ],
  // The runner's words for a board answering 502 to its pull, as one restarting behind an ingress
  // does, which it marks `transient`; marked or not, and whatever the answer's body says.
  [
    "claude",
    failed(
      "the runner could not run the turn: Error: GET /runner/board/manifest answered 502: <html>bad gateway</html>",
      { transient: true },
    ),
    "network",
  ],
  [
    "codex",
    failed(
      "the runner could not run the turn: Error: GET /runner/board/manifest answered 502: <html>bad gateway</html>",
    ),
    "network",
  ],
  [
    "claude",
    failed(
      "the runner could not run the turn: Error: POST /runner/board/read answered 429: Too Many Requests",
      { transient: true },
    ),
    "network",
  ],
  // The Antigravity adapter's, for a relay whose handshake with the board was refused, cut, or
  // left unanswered, or answered 401 or 5xx, which it marks `transient`, against a stub board.
  [
    "antigravity",
    failed(
      "the board's MCP handshake failed before agy opened the session, on each of 2 tries: TypeError: fetch failed, caused by Error: connect ECONNREFUSED 127.0.0.1:4700",
      { transient: true },
    ),
    "network",
  ],
  [
    "antigravity",
    failed(
      "the board's MCP handshake failed before agy opened the session, on each of 2 tries: no answer within 15000 ms",
      { transient: true },
    ),
    "network",
  ],
  [
    "antigravity",
    failed(
      "the board's MCP handshake failed before agy opened the session, on each of 2 tries: the board answered initialize with 401",
      { transient: true },
    ),
    "network",
  ],
  // And one it answered otherwise, which the adapter does not mark.
  [
    "antigravity",
    failed(
      "the board's MCP handshake failed before agy opened the session, on each of 2 tries: the board answered initialize with 404",
    ),
    "other",
  ],
  // The Grok Build adapter's, for a board that did not answer its check before a prompt, and for a
  // key the service refused and a plan used up, before the SDK's own words.
  [
    "grok",
    failed(
      "the board's MCP handshake failed before the prompt was sent, on each of 2 tries: no answer within 15000 ms",
      { transient: true },
    ),
    "network",
  ],
  ["grok", failed("Not logged in to Grok Build: Invalid User API Key"), "auth"],
  ["grok", failed("usage limit reached: Usage limit exceeded"), "limit"],
  [
    "claude",
    failed(
      'Claude Code process exited with code 1. stderr: [claude-code:unrecognized_model] {"model":"model-x","query_source":"sdk"}',
    ),
    "model",
  ],
  ["claude", failed("API Error: 499 Client Closed Request"), "service"],
  // Claude Code's words against a stub, in docs/internals/adapters.md.
  [
    "claude",
    failed(
      "API Error: Repeated 529 Overloaded errors. The API is at capacity — this is usually temporary.",
      { transient: true },
    ),
    "service",
  ],
  ["claude", failed("API Error: 500 Internal server error.", { transient: true }), "service"],
  ["codex", failed("Selected model is at capacity. Please try a different model."), "service"],
  [
    "codex",
    failed("Selected model is at capacity. Please try a different model.", { transient: true }),
    "service",
  ],
  // A mark the words leave is the adapters', the model service's: Claude Code's words for a
  // connection that failed or timed out, against a stub, and Codex 0.170.0's for
  // `policyCapacityUnavailable`, through the adapter, for a stub answering a 503 with the code.
  ["claude", failed("Request timed out", { transient: true }), "service"],
  ["claude", failed("API Error: Connection dropped (ECONNRESET).", { transient: true }), "service"],
  [
    "codex",
    failed("Policy-restricted capacity is unavailable. Please try again later.", {
      transient: true,
    }),
    "service",
  ],
  // Codex 0.170.0's for a stream it gave up on, through the adapter, for a stub cutting every body
  // on the way and one closing every socket with no answer, and a compaction's, which stays one.
  [
    "codex",
    failed(
      "stream disconnected before completion: Transport error: network error: error decoding response body",
      { transient: true },
    ),
    "service",
  ],
  [
    "codex",
    failed("stream disconnected before completion: error sending request", { transient: true }),
    "service",
  ],
  [
    "codex",
    failed(
      "Error running remote compact task: stream disconnected before completion: error sending request",
      { transient: true },
    ),
    "compaction",
  ],
  ["claude", failed("runner runner-1 went away during the turn"), "runner_dropped"],
  ["claude", failed("runner runner-1 restarted during the turn"), "runner_dropped"],
  ["codex", failed("runner runner-1 restarted during the turn"), "runner_dropped"],
  [
    "claude",
    failed("the turn never reached runner runner-1, which went away", { transient: true }),
    "runner_dropped",
  ],
  // The hub's, for a runner gone before the job was sent to it, and before the turn was placed.
  [
    "codex",
    failed("runner runner-1 went away before the turn", { transient: true }),
    "runner_dropped",
  ],
  ["claude", failed("the runner is gone"), "runner_dropped"],
  [
    "claude",
    failed("Failed to authenticate: OAuth session expired and could not be refreshed"),
    "auth",
  ],
  ["claude", failed("Not logged in · Please run /login"), "auth"],
  // The account's refusals, as the live board logged them, an id left out.
  [
    "claude",
    failed(
      "API Error: Your account can't receive replies from Claude right now. You can find the next step in the Anthropic Verification Portal: https://portal.anthropic.com/verify?org=01ARZ3NDEKTSV4RRFFQ69G5FAV",
    ),
    "auth",
  ],
  [
    "claude",
    failed(
      "Claude Code can't use your Claude subscription, usually because a payment is past due · Pay or renew at https://claude.ai/settings/billing (if you just paid, try again shortly), or use an Anthropic API key instead",
    ),
    "auth",
  ],
  // Codex 0.165.0's words through the adapter, for a stub refusing its refresh token as revoked,
  // and the words its binary holds for a refresh that failed otherwise.
  [
    "codex",
    failed(
      "Your access token could not be refreshed because your refresh token was revoked. Please log out and sign in again.",
    ),
    "auth",
  ],
  [
    "codex",
    failed("Your access token could not be refreshed. Please log out and sign in again."),
    "auth",
  ],
  [
    "claude",
    failed(
      "could not prepare the workspace: Error: git clone --branch main https://github.com/example/demo.git /work/demo failed: Cloning into '/work/demo'...\nfatal: could not read Username for 'https://github.com': No such device or address",
    ),
    "auth",
  ],
  // agy 1.5.15's `-32000` with no sign-in, the turn's whole error through the adapter, whether agy
  // refused the new session, the resume, or the prompt.
  ["antigravity", failed("Authentication required"), "auth"],
  ["claude", failed("Claude Code process exited with code 1"), "other"],
  [
    "claude",
    failed(
      "Claude Code process exited with code 1. stderr: ⚠ claude.ai connectors are disabled because ANTHROPIC_API_KEY or another auth source is set",
    ),
    "other",
  ],
  [
    "claude",
    failed("the runner could not run the turn: Error: EIO: i/o error, scandir '/work/demo'"),
    "other",
  ],
  // Codex 0.170.0's words for an access-program refusal with no message of the provider's, which
  // the adapter does not mark transient.
  ["codex", failed("The requested access program is not enabled."), "other"],
  ["codex", failed(null), "other"],
];

describe("failureReason", () => {
  it.each(SHAPES)("counts a %s turn's failure under its reason: %j", (_cli, end, reason) => {
    expect(failureReason(end)).toBe(reason);
  });

  it("reads agy's sign-in words only as the whole error", () => {
    expect(failureReason(failed("Authentication required"))).toBe("auth");
    // Made up: the words inside another failure's, or with more after them, are no refusal of agy's.
    expect(failureReason(failed("the server answered 401: Authentication required"))).toBe("other");
    expect(failureReason(failed("Authentication required: renew the key"))).toBe("other");
  });

  it("gives every reason for some shape of both CLIs, and no reason outside the set", () => {
    const given = new Set(SHAPES.map(([, end]) => failureReason(end)));
    expect([...given].toSorted()).toEqual([...FAILURE_REASONS].toSorted());
    for (const cli of ["claude", "codex"]) {
      expect(SHAPES.some(([of]) => of === cli)).toBe(true);
    }
  });
});
