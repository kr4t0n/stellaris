import type {
  AgentBackend,
  AgentSpec,
  CliSetupGap,
  ResidentSession,
  ResidentStart,
  SessionId,
  TurnControl,
  TurnRequest,
  TurnResult,
} from "@stellaris/runner-core";
import type { AgentEvent, ModelOption } from "@stellaris/shared";
import os from "node:os";
import { kindOf, wordsOf } from "./failures.js";
import { AccountModels, modelsOf } from "./models.js";
import { sdkGap, SdkProcess, SdkRefusal, type SdkProcessHandlers } from "./sdk-process.js";
import { GrokSession, newSessionId, type GrokSessionOptions } from "./session.js";

export type GrokOptions = GrokSessionOptions;

/** For a process that opens no session, so has nothing to tell of one. */
const QUIET: SdkProcessHandlers = {
  message: () => undefined,
  modelCall: () => undefined,
  exit: () => undefined,
};

/** How long the setup check and the model list may wait for the service. */
const ASK_LIMIT_MS = 30_000;

/**
 * Grok Build through Cursor's TypeScript SDK. The SDK is no part of the package: it is loaded from
 * `sdkDir`, where the one version the adapter runs was installed, by a process that holds one
 * session. A cold turn starts that process, runs one prompt, and ends it; a resident session keeps
 * it between turns.
 */
export class GrokBackend implements AgentBackend {
  readonly kind = "grok" as const;
  readonly steers = true;
  readonly stops = true;

  private readonly models: AccountModels;

  constructor(private readonly options: GrokOptions) {
    this.models = new AccountModels(() => (options.now?.() ?? new Date()).getTime());
  }

  newSession(): Promise<SessionId> {
    return Promise.resolve(newSessionId());
  }

  startResident(
    spec: AgentSpec,
    start: ResidentStart,
    control?: TurnControl,
  ): Promise<ResidentSession> {
    return GrokSession.start(this.options, this.models, spec, start, control);
  }

  async runTurn(
    request: TurnRequest,
    onEvent?: (event: AgentEvent) => void,
    control?: TurnControl,
  ): Promise<TurnResult> {
    const session = await GrokSession.start(
      this.options,
      this.models,
      request.spec,
      request,
      control,
    );
    try {
      return await session.runTurn(request.prompt, onEvent, control);
    } finally {
      await session.close();
    }
  }

  /** The models the service lists for the sign-in, asked anew. */
  async listModels(): Promise<ModelOption[]> {
    return modelsOf(await this.models.read(() => this.ask((sdk) => sdk.models())));
  }

  /** Whether the SDK is there and the service takes its key, asked of the service with no model. */
  async checkSetup(): Promise<CliSetupGap | null> {
    const gap = await sdkGap(this.options.sdkDir);
    if (gap !== null) {
      return {
        gap: "missing",
        detail: gap,
        fix: "restart the runner, which installs it, or leave grok out of STELLARIS_CLIS",
      };
    }
    try {
      await this.ask((sdk) => sdk.check());
      return null;
    } catch (error) {
      if (error instanceof SdkRefusal && kindOf(error.failure) === "auth") {
        return {
          gap: "signed_out",
          detail: `Grok Build takes no key the runner has: ${error.failure.message.replace(/\.$/, "")}`,
          fix: "run `stellaris-runner login grok` with the runner's STELLARIS_RUNNER_DIR, or set GROK_BUILD_API_KEY",
        };
      }
      throw error instanceof SdkRefusal ? new Error(wordsOf(error.failure)) : error;
    }
  }

  /**
   * Signs the runner in: gives `onUrl` the link to open in any browser, waits for the user to
   * approve it there, for some twenty minutes at most, and answers when the key kept in the
   * account's `signInDir` expires. The key itself stays in the session's process.
   */
  async signIn(onUrl: (url: string) => void): Promise<Date> {
    const sdk = await SdkProcess.start(this.options, os.tmpdir(), { ...QUIET, loginUrl: onUrl });
    try {
      return new Date(await sdk.login());
    } finally {
      await sdk.close();
    }
  }

  /** One question to the service, from a process started for it that opens no session. */
  private async ask<T>(question: (sdk: SdkProcess) => Promise<T>): Promise<T> {
    const sdk = await SdkProcess.start(this.options, os.tmpdir(), QUIET);
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      sdk.kill();
    }, ASK_LIMIT_MS);
    try {
      return await question(sdk);
    } catch (error) {
      throw late ? new Error(`Grok Build did not answer within ${ASK_LIMIT_MS} ms`) : error;
    } finally {
      clearTimeout(timer);
      await sdk.close();
    }
  }
}
