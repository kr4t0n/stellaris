import type { CliKind, EffortOption, Member, ModelOption } from "@stellaris/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "../components/Button.js";
import { Picker, type Choice } from "../components/Picker.js";
import { failureOf } from "../lib/api.js";
import { useAgentModels, useSession } from "../lib/session.js";
import { Failure } from "./ThreadForms.js";

/** The CLI's default, as a choice: no model set on the citizen. */
const CLI_DEFAULT = "";
/** The model's default, as a choice: no effort set on the citizen. */
const MODEL_DEFAULT = "";

function choicesOf(listed: readonly ModelOption[], unlisted: string | null): Choice[] {
  const fallback = listed.find((model) => model.isDefault);
  return [
    {
      value: CLI_DEFAULT,
      name: "CLI default",
      id: fallback?.name ?? null,
      description: "Whatever the CLI runs when no model is set.",
    },
    ...listed.map((model) => ({
      value: model.id,
      name: model.name,
      id: model.name === model.id ? null : model.id,
      description: model.description,
    })),
    // A model set before, or by hand, stays choosable even when the CLI no longer lists it.
    ...(unlisted === null
      ? []
      : [{ value: unlisted, name: unlisted, id: null, description: "Not in the CLI's list." }]),
  ];
}

function effortChoicesOf(model: ModelOption | undefined, unlisted: string | null): Choice[] {
  return [
    {
      value: MODEL_DEFAULT,
      name: "Default",
      id: model?.defaultEffort ?? null,
      description: "Whatever the model runs unset.",
    },
    ...(model?.efforts ?? []).map((effort) => ({
      value: effort.id,
      name: effort.id,
      id: null,
      description: effort.description,
    })),
    ...(unlisted === null
      ? []
      : [{ value: unlisted, name: unlisted, id: null, description: "Not in the model's list." }]),
  ];
}

/**
 * Chooses the model a citizen's turns run with on `cli`, from the models that CLI lists, or its own
 * default, and the reasoning effort, from the levels the chosen model lists, or the model's own
 * default. `cli` is the citizen's own, or another chosen from its mark to switch it to, which
 * starts at both defaults, since a model and its levels belong to one CLI, and saves the three in
 * one write. All apply from the citizen's next turn.
 */
export function ModelForm({
  member,
  runsOn,
  cli,
  onDone,
}: {
  member: Member;
  /** The CLI the citizen runs on now. */
  runsOn: CliKind;
  /** The CLI the form chooses a model on. */
  cli: CliKind;
  onDone: () => void;
}) {
  const { api } = useSession();
  const client = useQueryClient();
  const models = useAgentModels(member.name, cli);
  const switching = cli !== runsOn;
  const current = switching ? CLI_DEFAULT : (member.model ?? CLI_DEFAULT);
  const currentEffort = switching ? MODEL_DEFAULT : (member.effort ?? MODEL_DEFAULT);
  const [choice, setChoice] = useState(current);
  const [effort, setEffort] = useState(currentEffort);
  const save = useMutation({
    mutationFn: async () => {
      if (switching) {
        await api.setCli(member.name, {
          cli,
          model: choice === CLI_DEFAULT ? null : choice,
          effort: effort === MODEL_DEFAULT ? null : effort,
        });
        return;
      }
      if (choice !== current) {
        await api.setModel(member.name, choice === CLI_DEFAULT ? null : choice);
      }
      if (effort !== currentEffort) {
        await api.setEffort(member.name, effort === MODEL_DEFAULT ? null : effort);
      }
    },
    onSettled: () => void client.invalidateQueries({ queryKey: ["members"] }),
    onSuccess: onDone,
  });

  const listed = models.data?.models ?? [];
  const unlisted =
    !switching && member.model !== undefined && !listed.some((model) => model.id === member.model)
      ? member.model
      : null;
  const modelOf = (value: string): ModelOption | undefined =>
    listed.find((model) => (value === CLI_DEFAULT ? model.isDefault : model.id === value));
  const efforts: readonly EffortOption[] = modelOf(choice)?.efforts ?? [];
  const effortUnlisted =
    effort !== MODEL_DEFAULT && !efforts.some((each) => each.id === effort) ? effort : null;
  // A model that takes none of the effort chosen drops it for its own default.
  const chooseModel = (value: string): void => {
    setChoice(value);
    const offered = modelOf(value)?.efforts ?? [];
    if (effort !== MODEL_DEFAULT && !offered.some((each) => each.id === effort)) {
      setEffort(MODEL_DEFAULT);
    }
  };
  const changed = switching || choice !== current || effort !== currentEffort;

  return (
    <form
      aria-label={`Model of ${member.name}`}
      className="space-y-2 border-b border-line bg-surface-2/20 p-3"
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate();
      }}
    >
      {/* Beside pickers this wide the buttons stay in their row; in a narrower form they go below. */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative flex min-w-0 flex-[1_1_264px] items-center gap-2">
          {models.isPending ? (
            <p className="min-w-0 flex-1 truncate text-meta">Asking {cli} for its models…</p>
          ) : models.error !== null ? (
            <p role="alert" className="min-w-0 flex-1 truncate text-xs text-red-400">
              {cli} did not list its models: {failureOf(models.error)}
            </p>
          ) : (
            <>
              <Picker
                label="Model"
                choices={choicesOf(listed, unlisted)}
                value={choice}
                onChange={chooseModel}
                spans
              />
              {efforts.length === 0 && effortUnlisted === null ? null : (
                <div className="flex w-32 shrink-0">
                  <Picker
                    label="Effort"
                    choices={effortChoicesOf(modelOf(choice), effortUnlisted)}
                    value={effort}
                    onChange={setEffort}
                    listClassName="right-0 w-64"
                  />
                </div>
              )}
            </>
          )}
        </div>
        <div className="ml-auto flex gap-2">
          <Button onClick={onDone}>Cancel</Button>
          <Button
            variant="primary"
            type="submit"
            disabled={save.isPending || !changed || models.error !== null}
          >
            {save.isPending ? "Saving…" : "Save"}
          </Button>
        </div>
      </div>
      <Failure error={save.error} />
    </form>
  );
}
