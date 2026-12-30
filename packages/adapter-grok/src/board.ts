import { describeError, TransientError } from "@stellaris/runner-core";
import { isDict, str, type Dict } from "./json.js";

/** The MCP version the check speaks, one the board's SDK takes. */
const MCP_PROTOCOL_VERSION = "2025-11-25";

/** How long each try of the check may take, and how many it gets. */
const CHECK_LIMIT_MS = 15_000;
const CHECK_TRIES = 2;

/** The board refusing a request of the check. */
class Refused extends Error {
  constructor(
    method: string,
    readonly status: number,
  ) {
    super(`the board answered ${method} with ${status}`);
  }
}

export interface BoardCheckOptions {
  readonly url: string;
  readonly token: string;
  readonly limitMs?: number | undefined;
  /** Ends the check at once, as when the turn is stopped. */
  readonly signal?: AbortSignal | undefined;
}

/**
 * Asks the board for its tools with the turn's token, as the SDK will. The SDK runs a prompt whose
 * MCP server it could not reach without that server's tools, and says nothing of it, so a turn asks
 * first and doesn't start where the board doesn't answer.
 */
export async function checkBoard(options: BoardCheckOptions): Promise<void> {
  let failure: unknown;
  for (let tries = 0; tries < CHECK_TRIES; tries += 1) {
    try {
      await listTools(options);
      return;
    } catch (error) {
      failure = error;
      if (options.signal?.aborted === true || !passesLater(error)) {
        break;
      }
    }
  }
  const later = passesLater(failure);
  const said = isTimeout(failure)
    ? `no answer within ${options.limitMs ?? CHECK_LIMIT_MS} ms`
    : failure instanceof Refused
      ? failure.message
      : describeError(failure);
  const words = `the board's MCP handshake failed before the prompt was sent${later ? `, on each of ${CHECK_TRIES} tries` : ""}: ${said}`;
  throw later ? new TransientError(words) : new Error(words);
}

async function listTools(options: BoardCheckOptions): Promise<void> {
  const limit = AbortSignal.timeout(options.limitMs ?? CHECK_LIMIT_MS);
  const signal = options.signal === undefined ? limit : AbortSignal.any([limit, options.signal]);
  const opened = await call(options, signal, "initialize", {
    protocolVersion: MCP_PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: "stellaris-runner", version: "0.0.0" },
  });
  const version = str(opened["protocolVersion"]);
  const listed = await call(options, signal, "tools/list", {}, version);
  if (!Array.isArray(listed["tools"]) || listed["tools"].length === 0) {
    throw new Error("the board's tools/list answer lists no tools");
  }
}

async function call(
  options: BoardCheckOptions,
  signal: AbortSignal,
  method: string,
  params: Dict,
  version?: string,
): Promise<Dict> {
  const response = await fetch(options.url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${options.token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(version === undefined ? {} : { "mcp-protocol-version": version }),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: method, method, params }),
    signal,
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Refused(method, response.status);
  }
  const answer = messagesOf(await response.text(), response.headers.get("content-type")).find(
    (each) => isDict(each) && each["id"] === method,
  );
  if (!isDict(answer) || !isDict(answer["result"])) {
    throw new Error(`the board answered ${method} with no result`);
  }
  return answer["result"];
}

/** The JSON-RPC messages of a JSON body, or of an event stream's `data` lines. */
function messagesOf(text: string, type: string | null): unknown[] {
  const bodies =
    type?.includes("text/event-stream") === true
      ? text.split(/\r?\n/).flatMap((line) => (line.startsWith("data:") ? [line.slice(5)] : []))
      : [text];
  return bodies.flatMap((body): unknown[] => {
    try {
      return [JSON.parse(body)];
    } catch {
      return [];
    }
  });
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error && error.name === "TimeoutError";
}

/**
 * Whether the board may answer in a minute: out of reach, which fetch reports as a `TypeError`;
 * silent past the limit; or a 401, 429, or 5xx. A 401 is a board that no longer knows the turn's
 * token, as after its restart, and the wake that goes again carries a new one.
 */
function passesLater(error: unknown): boolean {
  if (error instanceof Refused) {
    return error.status === 401 || error.status === 429 || error.status >= 500;
  }
  return (
    isTimeout(error) ||
    (error instanceof TypeError &&
      (error.message === "fetch failed" || error.message === "terminated"))
  );
}
