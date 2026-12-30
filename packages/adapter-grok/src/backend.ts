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
import { modelsOf } from "./models.js";
import { sdkGap, SdkProcess, SdkRefusal } from "./sdk-process.js";
import { GrokSession, newSessionId, type GrokSessionOptions } from "./session.js";

export type GrokOptions = GrokSessionOptions;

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

  constructor(private readonly options: GrokOptions) {}

  newSession(): Promise<SessionId> {
    return Promise.resolve(newSessionId());
  }

  startResident(
    spec: AgentSpec,
    start: ResidentStart,
    control?: TurnControl,
  ): Promise<ResidentSession> {
    return GrokSession.start(this.options, spec, start, control);
  }

  async runTurn(
    request: TurnRequest,
    onEvent?: (event: AgentEvent) => void,
    control?: TurnControl,
  ): Promise<TurnResult> {
    const session = await GrokSession.start(this.options, request.spec, request, control);
    try {
      return await session.runTurn(request.prompt, onEvent, control);
    } finally {
      await session.close();
    }
  }

  /** The offered models as the service lists them for the sign-in. */
  async listModels(): Promise<ModelOption[]> {
    return modelsOf(await this.ask((sdk) => sdk.models()));
  }

  /** Whether the SDK is there and the service takes its key, asked of the service with no model. */
  async checkSetup(): Promise<CliSetupGap | null> {
    const gap = await sdkGap(this.options.sdkDir);
    if (gap !== null) {
      return {
        gap: "missing",
        detail: gap,
        fix: "install that version there, or leave grok out of STELLARIS_CLIS",
      };
    }
    try {
      await this.ask((sdk) => sdk.check());
      return null;
    } catch (error) {
      if (error instanceof SdkRefusal && kindOf(error.failure) === "auth") {
        return {
          gap: "signed_out",
          detail: `Grok Build takes no key the runner has: ${error.failure.message}`,
          fix: "sign the SDK in as the account the runner runs as, or set GROK_BUILD_API_KEY",
        };
      }
      throw error instanceof SdkRefusal ? new Error(wordsOf(error.failure)) : error;
    }
  }

  /** One question to the service, from a process started for it that opens no session. */
  private async ask<T>(question: (sdk: SdkProcess) => Promise<T>): Promise<T> {
    const sdk = await SdkProcess.start(this.options, os.tmpdir(), {
      message: () => undefined,
      modelCall: () => undefined,
      exit: () => undefined,
    });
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
