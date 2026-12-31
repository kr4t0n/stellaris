import { ModelOptionSchema, type ModelOption } from "@stellaris/shared";
import type { ListedModel, ModelChoice } from "./protocol.js";

/** The parameters a model is always sent with, and the name of the one its effort goes in. */
interface OfferedModel {
  readonly effort?: string;
  readonly params: ModelChoice["params"];
}

/** The service runs a model's fast variant unless told not to. */
const NOT_FAST = { id: "fast", value: "false" };

/**
 * The models offered, of the many the SDK lists: the ones every paid plan includes. Most others are
 * other companies', whose use the X Subscription always bills on top of the plan.
 */
const OFFERED: ReadonlyMap<string, OfferedModel> = new Map([
  // Unset, the context is 500k, which runs in the service's max mode.
  [
    "grok-4.7",
    { effort: "reasoning_effort", params: [{ id: "context", value: "256k" }, NOT_FAST] },
  ],
  ["grok-4.6", { effort: "effort", params: [NOT_FAST] }],
  ["grok-4.5", { effort: "effort", params: [NOT_FAST] }],
  ["composer-2.5", { params: [NOT_FAST] }],
]);

export const OFFERED_MODELS: readonly string[] = [...OFFERED.keys()];

/** The model a citizen with none set runs. */
export const DEFAULT_MODEL = "grok-4.7";

/** The four names as a sentence lists them. */
export const OFFERED_NAMES = new Intl.ListFormat("en", { type: "disjunction" }).format(
  OFFERED_MODELS,
);

/** The model and effort a citizen has, as the SDK takes them. */
export function modelChoice(model: string | undefined, effort: string | undefined): ModelChoice {
  const id = model ?? DEFAULT_MODEL;
  const offered = OFFERED.get(id);
  if (offered === undefined) {
    throw new Error(`${id} is not offered on Grok Build here, only ${OFFERED_NAMES}`);
  }
  if (effort === undefined) {
    return { id, params: offered.params };
  }
  if (offered.effort === undefined) {
    throw new Error(`${id} takes no reasoning effort, and ${effort} is set`);
  }
  return { id, params: [...offered.params, { id: offered.effort, value: effort }] };
}

/** The offered models of those the SDK lists, each with the efforts it lists for it. */
export function modelsOf(listed: readonly ListedModel[]): ModelOption[] {
  return listed.flatMap((model) => {
    const offered = OFFERED.get(model.id);
    if (offered === undefined) {
      return [];
    }
    const efforts = model.params.find(({ id }) => id === offered.effort)?.values ?? [];
    const defaultEffort = model.defaults.find(({ id }) => id === offered.effort)?.value;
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

/**
 * Whether a sub-agent may run on the model its call names: its parent's, or one of the offered
 * models. The tool that starts one lists them by names of its own, with an effort, such as
 * `grok-4.7-low` and `cursor-grok-4.5-high`, and takes `grok-4.5` from no call.
 */
export function offersSubagent(model: string | undefined): boolean {
  if (model === undefined || model === "" || model === "inherit") {
    return true;
  }
  const name = model.replace(/^cursor-/, "");
  return OFFERED_MODELS.some((id) => name === id || name.startsWith(`${id}-`));
}

/** Whether the model takes a schema for its last message: Composer refuses the prompt that has one. */
export function takesOutputSchema(model: string): boolean {
  return model.startsWith("grok-");
}
