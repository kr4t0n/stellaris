import type { SDKJsonValue, SDKMessage } from "@cursor/sdk";

/**
 * What the adapter and the process that holds one session's SDK say to each other over Node's
 * message channel. Every request carries an id and gets one answer; between them the process sends
 * what the SDK reports of the prompt in flight. Types alone, so the process imports nothing of the
 * package as it runs.
 */

/** A model as the SDK takes one: its id and the values of its own parameters. */
export interface ModelChoice {
  readonly id: string;
  readonly params: readonly { readonly id: string; readonly value: string }[];
}

/** Opens the session, a new one under the id given or the saved one. */
export interface OpenRequest {
  readonly op: "open";
  readonly session: string;
  readonly newSession: boolean;
  readonly model: ModelChoice;
  /** The turn's workspace, whose project settings and rules load. */
  readonly cwd: string;
  /** The folders of ours that hold the session's rules files, one each. */
  readonly rulesDirs: readonly string[];
  /** Where the SDK keeps this session. */
  readonly storeDir: string;
  readonly mcp: { readonly url: string; readonly token: string };
}

/** Sends one prompt and answers with how it ended. */
export interface PromptRequest {
  readonly op: "prompt";
  readonly text: string;
  readonly outputSchema?: Record<string, SDKJsonValue> | undefined;
}

/** Every request but the import of the SDK, which each process gets first. */
export type SdkRequest =
  | { readonly op: "load"; readonly entry: string; readonly homeDir: string }
  | OpenRequest
  | PromptRequest
  /** Adds to the prompt in flight; answers whether the model got it, once that is known. */
  | { readonly op: "steer"; readonly text: string }
  | { readonly op: "cancel" }
  /** What the session has used and cost so far, as the service's record has it. */
  | { readonly op: "usage" }
  /** Asks the service who the sign-in is, and answers nothing of it. */
  | { readonly op: "check" }
  /** Signs in: tells where the user does, waits for it, and keeps the key in the SDK's home. */
  | { readonly op: "login" }
  | { readonly op: "models" }
  | { readonly op: "close" };

export type NumberedRequest = SdkRequest & { readonly id: number };

/** A failure in the SDK's words, with what it says of its kind. */
export interface SdkFailure {
  readonly message: string;
  readonly name?: string | undefined;
  readonly code?: string | undefined;
  /** SQLite's primary result code, where its refusal of the session's store is behind it. */
  readonly sqlite?: number | undefined;
}

/**
 * Token counts as the SDK gives them. A run's `inputTokens` holds the cached ones and the service's
 * record's doesn't, so neither is read: `totalTokens` counts every token once in both.
 */
export interface SdkTokens {
  readonly totalTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
}

/** How a prompt ended. */
export interface PromptEnd {
  readonly status: "finished" | "error" | "cancelled";
  readonly result?: string | undefined;
  readonly structured?: unknown;
  readonly error?: SdkFailure | undefined;
  /** Absent when the prompt was cancelled. Leaves sub-agents out. */
  readonly usage?: SdkTokens | undefined;
}

/** The service's record of the whole session, its sub-agents included. */
export interface SessionRecord {
  readonly usage: SdkTokens;
  /** What was charged, in cents; absent while the service has not said. */
  readonly chargedCents?: number | undefined;
}

/** A model as the SDK lists it, cut to what the adapter reads. */
export interface ListedModel {
  readonly id: string;
  readonly name: string;
  readonly params: readonly { readonly id: string; readonly values: readonly string[] }[];
  /** The default variant's parameters. */
  readonly defaults: readonly { readonly id: string; readonly value: string }[];
}

/** What each request is answered with; `done` for one that asks for nothing back. */
export type Answer =
  | { readonly to: "prompt"; readonly value: PromptEnd }
  | { readonly to: "steer"; readonly value: boolean }
  | { readonly to: "usage"; readonly value: SessionRecord }
  | { readonly to: "models"; readonly value: readonly ListedModel[] }
  /** When the key expires, in epoch milliseconds, and nothing else of it. */
  | { readonly to: "login"; readonly value: number }
  | { readonly to: "done" };

export type FromSdk =
  | { readonly type: "answer"; readonly id: number; readonly answer: Answer }
  | { readonly type: "refusal"; readonly id: number; readonly failure: SdkFailure }
  /** One of the SDK's messages about the prompt in flight. */
  | { readonly type: "message"; readonly message: SDKMessage }
  | { readonly type: "login-url"; readonly url: string }
  /** The input of the model request that just ended, on the session's own thread. */
  | { readonly type: "model-call"; readonly inputTokens: number };
