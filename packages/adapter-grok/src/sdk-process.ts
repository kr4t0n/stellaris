import { fork, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { copyFile, link, mkdir, readFile, rename, rm, rmdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { accountHome, CLI_ENV, linkTo } from "@stellaris/runner-core";
import { RUNNER_TOKEN_ENV } from "@stellaris/shared";
import type { SDKMessage } from "@cursor/sdk";
import { isDict } from "./json.js";
import type {
  Answer,
  FromSdk,
  ListedModel,
  OpenRequest,
  PromptEnd,
  PromptRequest,
  SdkFailure,
  SdkRequest,
  SessionRecord,
} from "./protocol.js";
import { SDK_VERSION } from "./sdk-lock.js";

/** How long the process may take to let its session go, and then to end, before it is killed. */
const CLOSE_LIMIT_MS = 5_000;
const EXIT_LIMIT_MS = 2_000;

/** How long an ended process's last output may take to be read. */
const OUTPUT_LIMIT_MS = 500;

const STDERR_TAIL = 20;

export interface SdkProcessOptions {
  /** The folder `@cursor/sdk` was installed in, the one that holds `node_modules`. */
  readonly sdkDir: string;
  /**
   * The home folder the SDK has in place of the account's, whose settings, hooks, and skills it
   * would load: it holds the one setting of ours, and a link to the account's sign-in. Commands
   * keep the account's.
   */
  readonly homeDir: string;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  /** Every line the process writes, the SDK's log included. */
  readonly stderr?: ((line: string) => void) | undefined;
  /** The process's own script, for tests and for a package that ships it under another name. */
  readonly childPath?: string | undefined;
}

/** What the process tells of the prompt in flight, and of its own end. */
export interface SdkProcessHandlers {
  readonly message: (message: SDKMessage) => void;
  /** A model request of the session's own thread ended, its whole input this large. */
  readonly modelCall: (inputTokens: number) => void;
  /** The process ended, for this reason in words. */
  readonly exit: (words: string) => void;
  /** Where the user signs in, for a process asked to. */
  readonly loginUrl?: ((url: string) => void) | undefined;
}

/** What takes a request's answer, as it arrives in its order among the SDK's messages. */
interface Waiting {
  readonly resolve: (answer: Answer) => void;
  readonly reject: (error: Error) => void;
}

/** A request the SDK refused, in its words. */
export class SdkRefusal extends Error {
  constructor(readonly failure: SdkFailure) {
    super(failure.message);
  }
}

/** Why the installed SDK can't be used, or null: it isn't there, or it is another version. */
export async function sdkGap(sdkDir: string): Promise<string | null> {
  let manifest: unknown;
  try {
    manifest = JSON.parse(await readFile(path.join(sdkRoot(sdkDir), "package.json"), "utf8"));
  } catch {
    return `@cursor/sdk is not installed in ${sdkDir}`;
  }
  const version = isDict(manifest) ? manifest["version"] : undefined;
  return version === SDK_VERSION
    ? null
    : `@cursor/sdk in ${sdkDir} is ${String(version)}, not ${SDK_VERSION}`;
}

function sdkRoot(sdkDir: string): string {
  return path.join(sdkDir, "node_modules", "@cursor", "sdk");
}

/** Cursor's credit lines for commits and pull requests, off: they carry a citizen's own alone. */
const SETTINGS = JSON.stringify({
  attribution: { attributeCommitsToAgent: false, attributePRsToAgent: false },
});

/** Where the SDK keeps its settings, in the home folder it is given. */
function configDir(homeDir: string): string {
  return path.join(homeDir, ".cursor");
}

/** Writes our settings where the SDK reads them, at once whole, since other sessions may read. */
async function writeSettings(homeDir: string): Promise<void> {
  const file = path.join(configDir(homeDir), "cli-config.json");
  if ((await readFile(file, "utf8").catch(() => null)) === SETTINGS) {
    return;
  }
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const staged = `${file}.${randomUUID()}`;
  await writeFile(staged, SETTINGS);
  await rename(staged, file);
}

/** Where the SDK keeps its sign-in, in a home folder. */
export function signInDir(home: string): string {
  return path.join(configDir(home), "sdk");
}

/**
 * Links the folder of the SDK's sign-in to the account's, which every use of the SDK there shares.
 * The folder is linked because the SDK puts a new file in the old one's place, which would take a
 * link to the file alone with it.
 */
async function shareSignIn(options: SdkProcessOptions): Promise<void> {
  const own = signInDir(options.homeDir);
  const account = signInDir(accountHome({ ...process.env, ...options.env }));
  await mkdir(account, { recursive: true, mode: 0o700 });
  if (await linkTo(own, account)) {
    return;
  }
  // Stellaris 0.6.0 kept the runner's sign-in in a folder here. Processes start side by side, so
  // the account has the sign-in before the link can take the folder's place.
  const refused = await copyNew(path.join(own, "auth.json"), path.join(account, "auth.json"));
  if (refused !== null && refused !== "ENOENT" && refused !== "EEXIST") {
    options.stderr?.(
      `the runner's own sign-in stays in ${own}, since copying it to ${account} failed (${refused})`,
    );
    return;
  }
  const aside = `${own}.${randomUUID()}`;
  await mkdir(aside, { mode: 0o700 });
  // Only a folder can take a folder's place: another process's link stays where it is.
  const moved = await rename(own, aside).then(
    () => true,
    () => false,
  );
  await linkTo(own, account);
  if (!moved) {
    await rmdir(aside);
    return;
  }
  const [left, shared] = await Promise.all(
    [aside, account].map((folder) => readFile(path.join(folder, "auth.json")).catch(() => null)),
  );
  if (!left || shared?.equals(left) === true) {
    await rm(aside, { recursive: true });
  } else {
    options.stderr?.(
      `the runner's own sign-in was left in ${aside}, since the account has one of its own`,
    );
  }
}

/** Copies a file to where there is none, at once whole, or gives the code of what refused it. */
async function copyNew(from: string, to: string): Promise<string | null> {
  const staged = `${to}.${randomUUID()}`;
  try {
    await copyFile(from, staged);
    await link(staged, to);
    return null;
  } catch (error) {
    return error instanceof Error && "code" in error ? String(error.code) : String(error);
  } finally {
    await rm(staged, { force: true });
  }
}

/**
 * The runner's environment for a process it starts, which the commands an agent runs there
 * inherit: without the runner's own token or a Claude Code session's markers.
 */
export function cliEnv(
  more: Readonly<Record<string, string | undefined>> | undefined,
): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) =>
          key !== RUNNER_TOKEN_ENV && key !== "CLAUDECODE" && !key.startsWith("CLAUDE_CODE_"),
      ),
    ),
    ...more,
    ...CLI_ENV,
  };
}

/** The process that holds one session's SDK, from its start to its end. */
export class SdkProcess {
  private nextId = 1;
  private readonly pending = new Map<number, Waiting>();
  private readonly tail: string[] = [];
  private readonly exited = Promise.withResolvers<void>();
  private gone = false;

  private constructor(
    private readonly child: ChildProcess,
    options: SdkProcessOptions,
    private readonly handlers: SdkProcessHandlers,
  ) {
    const read = [child.stdout, child.stderr].map(async (stream) => {
      if (stream === null) {
        return;
      }
      const lines = createInterface({ input: stream, crlfDelay: Infinity });
      lines.on("line", (line) => {
        options.stderr?.(line);
        // The SDK's own log goes to stdout; what a dying process says goes to stderr.
        if (stream === child.stderr) {
          this.tail.push(line);
          if (this.tail.length > STDERR_TAIL) this.tail.shift();
        }
      });
      await once(lines, "close");
    });
    child.on("message", (message: FromSdk) => this.receive(message));
    child.on("error", (error) => {
      // One that never started has no end to wait for; any other error comes with a request.
      if (child.pid === undefined) {
        this.end(error.message);
      }
    });
    child.on("exit", () => {
      void (async () => {
        // A command it left running may hold its output open.
        await within(Promise.all(read), OUTPUT_LIMIT_MS);
        this.end(this.tail.join("\n").trim());
      })();
    });
  }

  /** Starts the process in `cwd` and has it load the SDK. */
  static async start(
    options: SdkProcessOptions,
    cwd: string,
    handlers: SdkProcessHandlers,
  ): Promise<SdkProcess> {
    const gap = await sdkGap(options.sdkDir);
    if (gap !== null) {
      throw new Error(gap);
    }
    await writeSettings(options.homeDir);
    await shareSignIn(options);
    const script = options.childPath ?? fileURLToPath(new URL("./child.js", import.meta.url));
    const child = fork(script, [], {
      cwd,
      // The SDK looks for its settings here before its home folder.
      env: { ...cliEnv(options.env), CURSOR_CONFIG_DIR: configDir(options.homeDir) },
      execArgv: [],
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    const started = new SdkProcess(child, options, handlers);
    const entry = path.join(sdkRoot(options.sdkDir), "dist", "esm", "index.js");
    try {
      await started.ask({
        op: "load",
        entry: pathToFileURL(entry).href,
        homeDir: options.homeDir,
      });
    } catch (error) {
      await started.close();
      throw error;
    }
    return started;
  }

  async open(request: Omit<OpenRequest, "op">): Promise<void> {
    await this.ask({ op: "open", ...request });
  }

  async prompt(request: Omit<PromptRequest, "op">): Promise<PromptEnd> {
    const answer = await this.ask({ op: "prompt", ...request });
    return answer.to === "prompt" ? answer.value : unexpected(answer);
  }

  /**
   * Adds to the prompt in flight, and calls `delivered` once the model has it, before anything the
   * model said after it: a promise would settle after messages read from the channel with it.
   */
  steer(text: string, delivered: () => void): void {
    this.send(
      { op: "steer", text },
      {
        resolve: (answer) => {
          if (answer.to === "steer" && answer.value) {
            delivered();
          }
        },
        reject: () => undefined,
      },
    );
  }

  async cancel(): Promise<void> {
    await this.ask({ op: "cancel" });
  }

  async usage(): Promise<SessionRecord> {
    const answer = await this.ask({ op: "usage" });
    return answer.to === "usage" ? answer.value : unexpected(answer);
  }

  async models(): Promise<readonly ListedModel[]> {
    const answer = await this.ask({ op: "models" });
    return answer.to === "models" ? answer.value : unexpected(answer);
  }

  /** Has the service take the sign-in, or refuse it. */
  async check(): Promise<void> {
    await this.ask({ op: "check" });
  }

  /** Signs in through a link the handler is given, and answers when the key it keeps expires. */
  async login(): Promise<number> {
    const answer = await this.ask({ op: "login" });
    return answer.to === "login" ? answer.value : unexpected(answer);
  }

  private ask(request: SdkRequest): Promise<Answer> {
    return new Promise((resolve, reject) => {
      this.send(request, { resolve, reject });
    });
  }

  private send(request: SdkRequest, waiting: Waiting): void {
    if (this.gone || !this.child.connected) {
      waiting.reject(new Error("the session's process has ended"));
      return;
    }
    const id = this.nextId++;
    this.pending.set(id, waiting);
    this.child.send({ ...request, id }, (error) => {
      if (error !== null) {
        this.pending.delete(id);
        waiting.reject(error);
      }
    });
  }

  /** Lets the session go, which ends the commands its turns left running, and then the process. */
  async close(): Promise<void> {
    await within(
      this.ask({ op: "close" }).catch(() => undefined),
      CLOSE_LIMIT_MS,
    );
    if (this.child.connected) {
      this.child.disconnect();
    }
    await within(this.exited.promise, EXIT_LIMIT_MS);
    this.kill();
    await this.exited.promise;
  }

  /** Ends the process at once, whatever it holds. */
  kill(): void {
    if (!this.gone) {
      this.child.kill("SIGKILL");
    }
  }

  private end(said: string): void {
    if (this.gone) {
      return;
    }
    this.gone = true;
    const words =
      said === ""
        ? "the session's process ended on its own"
        : `the session's process ended on its own: ${said}`;
    for (const { reject } of this.pending.values()) {
      reject(new Error(words));
    }
    this.pending.clear();
    this.handlers.exit(words);
    this.exited.resolve();
  }

  private receive(message: FromSdk): void {
    switch (message.type) {
      case "message":
        this.handlers.message(message.message);
        return;
      case "model-call":
        this.handlers.modelCall(message.inputTokens);
        return;
      case "login-url":
        this.handlers.loginUrl?.(message.url);
        return;
      case "answer":
        this.pending.get(message.id)?.resolve(message.answer);
        break;
      case "refusal":
        this.pending.get(message.id)?.reject(new SdkRefusal(message.failure));
        break;
    }
    this.pending.delete(message.id);
  }
}

function unexpected(answer: Answer): never {
  throw new Error(`the session's process answered with ${answer.to}`);
}

/** What `work` comes to, or undefined once `ms` have passed. */
export async function within<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
