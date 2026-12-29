import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it } from "vitest";
import { claudeEffort, ClaudeAgentBackend, modelOptions, type QueryFn } from "./index.js";

const LISTED: ModelInfo[] = [
  {
    value: "default",
    resolvedModel: "claude-opus-5-5",
    displayName: "Default (recommended)",
    description: "Opus 5.5",
  },
  {
    value: "opus",
    resolvedModel: "claude-opus-5-5",
    displayName: "Opus 5.5",
    description: "",
    supportsEffort: true,
    supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
  },
  {
    value: "sonnet",
    resolvedModel: "claude-sonnet-5",
    displayName: "Sonnet 5",
    description: "",
    supportsEffort: false,
    supportedEffortLevels: ["low"],
  },
  { value: "claude-opus-5-5", displayName: "Opus 5.5", description: "pinned" },
];

/** A query over `models` whose CLI answers `getSettings` with what `settings` gives for the id set. */
function listing(models: ModelInfo[], settings: (id: string) => unknown): QueryFn {
  let id = "";
  return () => ({
    [Symbol.asyncIterator]: () => ({
      next: () => Promise.resolve({ done: true as const, value: undefined }),
    }),
    supportedModels: () => Promise.resolve(models),
    applyFlagSettings: (flags) => {
      id = String(flags.model);
      return Promise.resolve();
    },
    getSettings: () => Promise.resolve(settings(id)),
  });
}

/** The default effort each model is listed with, by its id. */
const defaults = async (queryFn: QueryFn): Promise<Record<string, string | undefined>> =>
  Object.fromEntries(
    (await new ClaudeAgentBackend({ queryFn }).listModels()).map((model) => [
      model.id,
      model.defaultEffort,
    ]),
  );

/** A row of the SDK's model list, for a model that takes an effort. */
const row = (value: string, resolvedModel?: string): ModelInfo => ({
  value,
  ...(resolvedModel === undefined ? {} : { resolvedModel }),
  displayName: value,
  description: "",
  supportsEffort: true,
  supportedEffortLevels: ["low", "medium", "high"],
});

describe("Claude models", () => {
  it("drops the CLI's default entry and marks the first model it resolves to", () => {
    expect(modelOptions(LISTED)).toEqual([
      expect.objectContaining({ id: "opus", name: "Opus 5.5", description: "", isDefault: true }),
      expect.objectContaining({ id: "sonnet", name: "Sonnet 5", isDefault: false }),
      expect.objectContaining({ id: "claude-opus-5-5", description: "pinned", isDefault: false }),
    ]);
  });

  it("lists each model's effort levels, and as its default only the one it was found to run unset", () => {
    const [opus, sonnet, pinned] = modelOptions(LISTED);
    expect(opus?.efforts.map((effort) => effort.id)).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
    expect(opus?.efforts[0]).toEqual({
      id: "low",
      description: "Minimal thinking, fastest responses",
    });
    expect(opus).not.toHaveProperty("defaultEffort");
    expect(modelOptions(LISTED, new Map([["opus", "medium"]]))[0]?.defaultEffort).toBe("medium");
    // A model that says it takes no effort has none to choose, whatever else it lists.
    expect(sonnet?.efforts).toEqual([]);
    expect(sonnet).not.toHaveProperty("defaultEffort");
    expect(pinned?.efforts).toEqual([]);
  });

  it("takes only the effort levels Claude Code knows", () => {
    expect(claudeEffort("xhigh")).toBe("xhigh");
    expect(claudeEffort("minimal")).toBeUndefined();
    expect(claudeEffort(undefined)).toBeUndefined();
  });

  it("asks a query that takes no turn, and closes it", async () => {
    let closed = false;
    let sent = false;
    const queryFn: QueryFn = ({ prompt }) => {
      if (typeof prompt !== "string") {
        void (async () => {
          await prompt[Symbol.asyncIterator]().next();
          sent = true;
        })();
      }
      return {
        [Symbol.asyncIterator]: () => ({
          next: () => Promise.resolve({ done: true as const, value: undefined }),
        }),
        supportedModels: () => Promise.resolve(LISTED),
        close: () => {
          closed = true;
        },
      };
    };
    const models = await new ClaudeAgentBackend({ queryFn }).listModels();
    expect(models.map((model) => model.id)).toEqual(["opus", "sonnet", "claude-opus-5-5"]);
    expect(closed).toBe(true);
    expect(sent).toBe(false);
  });

  it("names as each model's default the effort the CLI says its next message would send", async () => {
    const applied: Record<string, unknown> = {
      opus: { model: "claude-opus-5-6", effort: "medium" },
      "claude-opus-5": { model: "claude-opus-5", effort: "high" },
      // One it sends no effort for, and one it runs at a level the model doesn't list.
      sonnet: { model: "claude-sonnet-5-6", effort: null },
      "claude-opus-4-7": { model: "claude-opus-4-7", effort: "xhigh" },
    };
    const models = [
      row("opus", "claude-opus-5-6"),
      row("claude-opus-5"),
      row("sonnet", "claude-sonnet-5-6"),
      row("claude-opus-4-7"),
    ];
    expect(await defaults(listing(models, (id) => ({ applied: applied[id] })))).toEqual({
      opus: "medium",
      "claude-opus-5": "high",
      sonnet: undefined,
      "claude-opus-4-7": undefined,
    });
  });

  it("names no default for a model the CLI passed over, still answering for the one before", async () => {
    const models = [row("sonnet", "claude-sonnet-5-6"), row("opus", "claude-opus-5-6")];
    const stuck = listing(models, () => ({
      applied: { model: "claude-sonnet-5-6", effort: "medium" },
    }));
    expect(await defaults(stuck)).toEqual({ sonnet: "medium", opus: undefined });
  });

  it("lists the models with no default when the CLI can't say what it would send", async () => {
    const models = [row("opus", "claude-opus-5-6"), row("claude-opus-5")];
    const none = { opus: undefined, "claude-opus-5": undefined };
    expect(await defaults(listing(models, () => ({ effective: {} })))).toEqual(none);
    const refusing = listing(models, () => {
      throw new Error("Unsupported control request subtype: get_settings");
    });
    expect(await defaults(refusing)).toEqual(none);
    const without: QueryFn = (params) => {
      const { getSettings: _, ...query } = listing(models, () => undefined)(params);
      return query;
    };
    expect(await defaults(without)).toEqual(none);
  });
});
