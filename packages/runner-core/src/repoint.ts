import { stat } from "node:fs/promises";
import { FileContentsSchema, type Name } from "@stellaris/shared";
import { RunnerHttpError, unreachable } from "./client.js";
import { replaceCredentials, savedCredentials, trimmed, type RunnerCredentials } from "./enroll.js";
import { describeError } from "./errors.js";
import type { RunnerLayout } from "./layout.js";

/** How long the new address may take to answer before it counts as out of reach. */
const ANSWER_MS = 10_000;

export interface Repointed {
  readonly name: Name;
  readonly from: string;
  readonly to: string;
  /** Whether the file changed; it does not when it already named the address. */
  readonly changed: boolean;
  /** Why the server at the new address could not be asked about the token, or null once it knew it. */
  readonly unchecked: string | null;
}

/**
 * The address as a runner's `STELLARIS_SERVER_URL` would hold it, or an error saying what is wrong.
 * `URL` drops characters that do not show, so the board would answer at an address holding one while
 * the text saved never equals the setting.
 */
function serverAddress(typed: string): string {
  const address = typed.trim();
  if (/[\p{C}\s]/u.test(address)) {
    throw new Error(
      "the new address holds a space or a character that does not show; type it again",
    );
  }
  const url = URL.canParse(address) ? new URL(address) : null;
  if (url === null || (url.protocol !== "http:" && url.protocol !== "https:")) {
    throw new Error(
      "the new address must start with http:// or https://, as STELLARIS_SERVER_URL does",
    );
  }
  if (url.username !== "" || url.password !== "") {
    throw new Error("the new address must hold no user name or password");
  }
  return trimmed(address);
}

/**
 * Asks the server at `serverUrl` whether it knows `token`, by reading no files of its board, which
 * changes nothing there and leaves a running runner's connection alone. Returns null when it does,
 * or why it could not be asked, and throws when what answers is no board or refuses the token. The
 * token goes to that address alone, never on to where it redirects.
 */
async function askAbout(
  serverUrl: string,
  token: string,
  fetchImpl: typeof fetch,
  answerMs: number,
): Promise<string | null> {
  const signal = AbortSignal.timeout(answerMs);
  let status: number;
  let location: string | null;
  let text: string;
  try {
    const response = await fetchImpl(`${serverUrl}/runner/board/read`, {
      method: "POST",
      redirect: "manual",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ paths: [] }),
      signal,
    });
    status = response.status;
    location = response.headers.get("location");
    text = await response.text();
    if (unreachable(new RunnerHttpError(status, ""))) {
      return `it answered ${status}`;
    }
  } catch (error) {
    if (signal.aborted) {
      return `it did not answer in ${answerMs / 1000} s`;
    }
    if (unreachable(error)) {
      return describeError(error);
    }
    throw error;
  }
  if (status === 401) {
    throw new Error(`the board at ${serverUrl} does not know this runner's token`);
  }
  if (status >= 300 && status < 400 && location !== null) {
    const target = URL.canParse(location, serverUrl) ? new URL(location, serverUrl) : null;
    throw new Error(
      `${serverUrl} redirects to ${target === null ? "another address" : `${target.origin}${target.pathname}`}; name the address the board itself answers at`,
    );
  }
  if (status !== 200 || !isBoardRead(text)) {
    throw new Error(
      `what answers at ${serverUrl} is not a Stellaris board (it answered ${status})`,
    );
  }
  return null;
}

function isBoardRead(text: string): boolean {
  try {
    return FileContentsSchema.safeParse(JSON.parse(text)).success;
  } catch {
    return false;
  }
}

async function ownCredentials(layout: RunnerLayout): Promise<RunnerCredentials | null> {
  const owner = await stat(layout.credentials).then(
    (file) => file.uid,
    (error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") {
        return null;
      }
      throw error;
    },
  );
  // The file is written again as whoever runs this, readable by them alone.
  if (owner !== null && process.getuid !== undefined && process.getuid() !== owner) {
    throw new Error(`${layout.credentials} belongs to another account; run this as the runner's`);
  }
  return savedCredentials(layout);
}

/**
 * Points a runner's saved credentials at the address its server moved to, so its next start there
 * connects as itself instead of asking to be enrolled. The token stays, and goes to the new address
 * only because the caller named it. Throws, with nothing changed, when nothing is saved, the
 * address cannot be one, or what answers there is not a board that knows the token.
 */
export async function repointCredentials(options: {
  readonly layout: RunnerLayout;
  readonly serverUrl: string;
  readonly fetch?: typeof fetch | undefined;
  readonly answerMs?: number | undefined;
}): Promise<Repointed> {
  const { layout } = options;
  const to = serverAddress(options.serverUrl);
  const held = await ownCredentials(layout);
  if (held === null) {
    throw new Error(
      `no credentials are saved at ${layout.credentials}; set STELLARIS_RUNNER_DIR to the runner's data directory. A runner on STELLARIS_RUNNER_TOKEN saves none and needs only the new STELLARIS_SERVER_URL`,
    );
  }
  const from = trimmed(held.serverUrl);
  if (from === to) {
    return { name: held.name, from, to, changed: false, unchecked: null };
  }
  const unchecked = await askAbout(
    to,
    held.token,
    options.fetch ?? fetch,
    options.answerMs ?? ANSWER_MS,
  );
  if (!(await replaceCredentials(layout, held, { ...held, serverUrl: to }))) {
    throw new Error(`${layout.credentials} changed meanwhile; look at the runner, then try again`);
  }
  return { name: held.name, from, to, changed: true, unchecked };
}
