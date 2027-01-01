import {
  type HeldWorkspace,
  FileContentsSchema,
  FileManifestSchema,
  RunnerMessageSchema,
  RunnerWelcomeSchema,
  TurnAckSchema,
  type CliGaps,
  type RunnerAnswer,
  type RunnerHelloInput,
  type RunnerMessage,
  type RunnerSyncReport,
  type RunnerWelcome,
  type TranscriptEntry,
  type TurnAck,
  type TurnOutcome,
} from "@stellaris/shared";
import type { MoveRemote } from "./executor.js";
import type { HomeRemote } from "./home.js";
import type { RemoteTree, TreeStream } from "./sync.js";

export class RunnerHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** How long the server asked to wait, from a 429's Retry-After. */
    readonly retryAfterMs?: number | undefined,
  ) {
    super(message);
  }
}

/**
 * Whether a call to the server failed on the way there or on the server's side, so the same call
 * may pass in a minute: the server answered 5xx or 429, or fetch failed for the network, which it
 * says with a `TypeError`, "fetch failed" before an answer and "terminated" while reading one, the
 * cause naming the socket's error. A refusal, or an answer the runner could not read, comes again.
 */
export function unreachable(error: unknown): boolean {
  if (error instanceof RunnerHttpError) {
    return error.status >= 500 || error.status === 429;
  }
  return (
    error instanceof TypeError &&
    (error.message === "fetch failed" || error.message === "terminated")
  );
}

/**
 * The waits before a read of the board's files goes again after the network cut it. A connection
 * kept alive between requests may be closed by the server just as the next request leaves on it,
 * which a slow link makes likely: the server's keep-alive starts once it has handed the last of an
 * answer to the network, while the runner is still reading it, and then reuses the connection.
 * Both reads are safe to send again, and the next goes on a new connection.
 */
const BOARD_READ_RETRY_MS = [0, 1_000];

/**
 * How long the event stream may stay silent before the runner takes it for dead: the server writes
 * a comment every 15 seconds, so this is three missed. Node's fetch alone waits five minutes.
 */
const STREAM_IDLE_MS = 45_000;

/**
 * The runner's side of the runner protocol over HTTP: register, hold the server's event stream,
 * and post events, outcomes, answers, warm sessions, and files back, all with the runner's token.
 */
export class RunnerClient {
  private readonly baseUrl: string;

  constructor(
    baseUrl: string,
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly streamIdleMs: number = STREAM_IDLE_MS,
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
  }

  /** Registers, giving up once `signal` aborts, as a stop does. */
  async hello(hello: RunnerHelloInput, signal?: AbortSignal): Promise<RunnerWelcome> {
    return RunnerWelcomeSchema.parse(await this.call("POST", "/runner/hello", hello, signal));
  }

  /**
   * Holds the server's event stream open and hands each message to `onMessage`, until the stream
   * ends, fails, goes silent for longer than the server's keepalives allow, or `signal` aborts.
   * `onOpen` runs once the server has attached the stream, and unknown or malformed messages are
   * reported and skipped.
   */
  async stream(
    signal: AbortSignal,
    handlers: {
      readonly onOpen?: (() => void) | undefined;
      readonly onMessage: (message: RunnerMessage) => void;
      readonly onMalformed?: ((problem: string) => void) | undefined;
    },
  ): Promise<void> {
    // A path that drops everything without closing the connection leaves a read waiting for good.
    const silent = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const listen = (): void => {
      clearTimeout(timer);
      timer = setTimeout(() => silent.abort(), this.streamIdleMs);
    };
    try {
      listen();
      const response = await this.fetchImpl(`${this.baseUrl}/runner/stream`, {
        headers: { authorization: `Bearer ${this.token}`, accept: "text/event-stream" },
        signal: AbortSignal.any([signal, silent.signal]),
      });
      if (!response.ok || response.body === null) {
        throw new RunnerHttpError(response.status, `the event stream answered ${response.status}`);
      }
      handlers.onOpen?.();
      await this.read(response.body, handlers, listen);
    } catch (error) {
      if (silent.signal.aborted && !signal.aborted) {
        throw new Error(`the event stream was silent for ${this.streamIdleMs / 1000}s`, {
          cause: error,
        });
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  private async read(
    body: ReadableStream<Uint8Array>,
    handlers: {
      readonly onMessage: (message: RunnerMessage) => void;
      readonly onMalformed?: ((problem: string) => void) | undefined;
    },
    heard: () => void,
  ): Promise<void> {
    const reader = body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    // A frame as large as an image's for `read_image` comes in hundreds of pieces. They are held
    // apart until one could end it, since joining each to the rest and searching again copies the
    // whole frame at every piece.
    const held: string[] = [];
    let last = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        return;
      }
      heard();
      if (!`${last}${value}`.includes("\n\n")) {
        held.push(value);
        last = value.at(-1) ?? last;
        continue;
      }
      buffer += held.join("") + value;
      held.length = 0;
      let end = buffer.indexOf("\n\n");
      while (end !== -1) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        end = buffer.indexOf("\n\n");
        const data = frame
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n");
        if (data === "") {
          continue;
        }
        try {
          const parsed = RunnerMessageSchema.safeParse(JSON.parse(data));
          if (parsed.success) {
            handlers.onMessage(parsed.data);
          } else {
            handlers.onMalformed?.(parsed.error.message);
          }
        } catch (error) {
          handlers.onMalformed?.(String(error));
        }
      }
      last = buffer.at(-1) ?? "";
    }
  }

  async events(turnId: string, entries: readonly TranscriptEntry[]): Promise<void> {
    await this.call("POST", `/runner/turns/${turnId}/events`, { entries });
  }

  /** Tells the server a turn's job arrived, so it need not send it again. */
  async received(turnId: string): Promise<void> {
    await this.call("POST", `/runner/turns/${turnId}/received`);
  }

  async outcome(turnId: string, outcome: TurnOutcome): Promise<TurnAck> {
    return TurnAckSchema.parse(await this.call("POST", `/runner/turns/${turnId}/outcome`, outcome));
  }

  async answer(request: string, answer: RunnerAnswer): Promise<void> {
    await this.call("POST", `/runner/requests/${request}`, answer);
  }

  async warm(keys: readonly string[], signal?: AbortSignal): Promise<void> {
    await this.call("POST", "/runner/warm", { warm: keys }, signal);
  }

  /** What the runner's CLIs lack now, in place of what its hello said. */
  async cliGaps(cliGaps: CliGaps, signal?: AbortSignal): Promise<void> {
    await this.call("POST", "/runner/cli-gaps", { cliGaps }, signal);
  }

  /** The conversations' workspaces this runner holds, so those that ended while it was away go. */
  async workspaces(workspaces: readonly HeldWorkspace[]): Promise<void> {
    await this.call("POST", "/runner/workspaces", { workspaces });
  }

  /**
   * The board's projection, read only. A read the network cut, or the server failed, goes again
   * twice (`BOARD_READ_RETRY_MS`) before it fails.
   */
  boardTree(): RemoteTree {
    return {
      manifest: async () =>
        FileManifestSchema.parse(await this.again(() => this.call("GET", "/runner/board/manifest")))
          .files,
      read: async (paths) =>
        FileContentsSchema.parse(
          await this.again(() => this.call("POST", "/runner/board/read", { paths })),
        ).files,
    };
  }

  private async again<T>(call: () => Promise<T>): Promise<T> {
    for (const wait of BOARD_READ_RETRY_MS) {
      try {
        return await call();
      } catch (error) {
        if (!unreachable(error)) {
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
    }
    return call();
  }

  /** How far the runner's sync of its board copy has come, which the server holds its turns for. */
  async syncReport(report: RunnerSyncReport): Promise<void> {
    await this.call("POST", "/runner/sync", report);
  }

  /** The board's whole projection in one answer, for a first copy, from the path after `after` on. */
  boardStream(): TreeStream {
    return {
      open: async (after, signal) => {
        const query = after === null ? "" : `?after=${encodeURIComponent(after)}`;
        const response = await this.fetchImpl(`${this.baseUrl}/runner/board/stream${query}`, {
          headers: { authorization: `Bearer ${this.token}` },
          signal,
        });
        if (!response.ok || response.body === null) {
          const text = await response.text().catch(() => "");
          throw new RunnerHttpError(
            response.status,
            `GET /runner/board/stream answered ${response.status}: ${text.slice(0, 500)}`,
          );
        }
        return response.body;
      },
    };
  }

  /**
   * Agents' home repositories on the server, which this runner may clone, fetch, and push while it
   * runs a turn of the agent.
   */
  homeRemote(): HomeRemote {
    return {
      url: (agent) => `${this.baseUrl}/runner/homes/${encodeURIComponent(agent)}/git`,
      authorization: `Authorization: Bearer ${this.token}`,
    };
  }

  /** A move's repository on the server, which this runner pushes to or clones while the move runs. */
  moveRemote(): MoveRemote {
    return {
      url: (move) => `${this.baseUrl}/runner/moves/${encodeURIComponent(move)}/git`,
      authorization: `Authorization: Bearer ${this.token}`,
    };
  }

  /** One request; the parsed JSON answer, or null for an empty one. */
  private async call(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(signal === undefined ? {} : { signal }),
    });
    const text = await response.text();
    if (!response.ok) {
      throw new RunnerHttpError(
        response.status,
        `${method} ${path} answered ${response.status}: ${text.slice(0, 500)}`,
      );
    }
    return text === "" ? null : JSON.parse(text);
  }
}
