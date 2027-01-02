import { ModelOptionSchema, type ModelOption } from "@stellaris/shared";
import type { ListedModel, ModelChoice } from "./protocol.js";

/** The model a citizen with none set runs. */
export const DEFAULT_MODEL = "grok-4.7";

/** The models every paid plan includes, which any citizen's sub-agents may run on. */
const INCLUDED_MODELS: readonly string[] = ["grok-4.7", "grok-4.6", "grok-4.5", "composer-2.5"];

/** The models a sub-agent may run on besides its turn's own, as a sentence lists them. */
export const INCLUDED_NAMES = new Intl.ListFormat("en").format(INCLUDED_MODELS);

/** What the parameter a model's effort goes in is called, which differs by model. */
const EFFORT_NAMES: ReadonlySet<string> = new Set(["reasoning_effort", "effort", "reasoning"]);

function effortOf(model: ListedModel): ListedModel["params"][number] | undefined {
  return model.params.find(({ id }) => EFFORT_NAMES.has(id));
}

/** A context as the service names its size, `256k` or `1m`, in thousands; any other as the largest. */
function sizeOf(context: string): number {
  const [, count, unit] = /^(\d+(?:\.\d+)?)([km])$/i.exec(context) ?? [];
  return count === undefined ? Infinity : Number(count) * (unit?.toLowerCase() === "m" ? 1000 : 1);
}

/**
 * What a model is always sent with: its smallest context, and its fast variant off. Left out, the
 * service takes its own defaults, for most models the largest context, and the fast variant for
 * Cursor's own.
 */
function settingsOf(model: ListedModel): ModelChoice["params"] {
  return model.params.flatMap(({ id, values }) => {
    if (id === "context" && values.length > 0) {
      return [{ id, value: values.reduce((a, b) => (sizeOf(b) < sizeOf(a) ? b : a)) }];
    }
    return id === "fast" && values.includes("false") ? [{ id, value: "false" }] : [];
  });
}

/** The model and effort a citizen has, as the SDK takes them, with the settings listed for it. */
export function modelChoice(
  listed: readonly ListedModel[],
  id: string,
  effort: string | undefined,
): ModelChoice {
  const model = listed.find((each) => each.id === id);
  if (model === undefined) {
    throw new Error(`${id} is not a model Grok Build lists for the runner's account`);
  }
  const params = settingsOf(model);
  if (effort === undefined) {
    return { id, params };
  }
  const takes = effortOf(model);
  if (takes === undefined) {
    throw new Error(`${id} takes no reasoning effort, and ${effort} is set`);
  }
  return { id, params: [...params, { id: takes.id, value: effort }] };
}

/** The models the SDK lists, in its order, each with the efforts it lists for it. */
export function modelsOf(listed: readonly ListedModel[]): ModelOption[] {
  return listed.flatMap((model) => {
    const effort = effortOf(model);
    const efforts = effort?.values ?? [];
    const defaultEffort = model.defaults.find(({ id }) => id === effort?.id)?.value;
    const parsed = ModelOptionSchema.safeParse({
      id: model.id,
      name: model.name,
      description: "",
      isDefault: model.id === DEFAULT_MODEL,
      efforts: efforts.map((id) => ({ id, description: "" })),
      ...(defaultEffort !== undefined && efforts.includes(defaultEffort) ? { defaultEffort } : {}),
    });
    return parsed.success ? [parsed.data] : [];
  });
}

/** How long a list of the account's models is used. */
const LIST_KEPT_MS = 60 * 60_000;

/**
 * The models the service lists for the account, kept for the sessions that follow, since it lets an
 * account read them only so many times a minute. Whoever needs them brings the process to ask with.
 */
export class AccountModels {
  private kept: { readonly at: number; readonly models: readonly ListedModel[] } | undefined;

  constructor(private readonly now: () => number) {}

  async read(ask: () => Promise<readonly ListedModel[]>): Promise<readonly ListedModel[]> {
    const models = await ask();
    this.kept = { at: this.now(), models };
    return models;
  }

  /** The list to run `id` by: the kept one, or a new one once that is old or doesn't name it. */
  async including(
    id: string,
    ask: () => Promise<readonly ListedModel[]>,
  ): Promise<readonly ListedModel[]> {
    const { kept } = this;
    return kept !== undefined &&
      this.now() - kept.at < LIST_KEPT_MS &&
      kept.models.some((model) => model.id === id)
      ? kept.models
      : this.read(ask);
  }
}

/**
 * Whether a sub-agent may run on the model its call names: the turn's own, or an included one. The
 * tool that starts one lists them by names of its own, most with an effort, such as
 * `gemini-4-neon-low` and `cursor-grok-4.5-high`, and takes `grok-4.5` from no call. Of the listed
 * models a name may begin with, the longest is meant: `gpt-5.4-mini-high` is GPT-5.4 Mini, not
 * GPT-5.4.
 */
export function offersSubagent(
  model: string | undefined,
  own: string,
  listed: readonly string[],
): boolean {
  if (model === undefined || model === "" || model === "inherit") {
    return true;
  }
  const name = model.replace(/^cursor-/, "");
  const [meant] = [own, ...INCLUDED_MODELS, ...listed]
    .filter((id) => name === id || name.startsWith(`${id}-`))
    .toSorted((a, b) => b.length - a.length);
  return meant !== undefined && (meant === own || INCLUDED_MODELS.includes(meant));
}

/**
 * Whether the model is given a schema for its last message. Composer and Gemini 4 Neon refuse the
 * prompt that has one. By the refusal's own words Claude's and GPT models take one, which has not
 * been run.
 */
export function takesOutputSchema(model: string): boolean {
  return model.startsWith("grok-");
}
