import type { AiChipModel, AiModel, ModelChip } from "./contracts.ts";
import { defaultEffortOf, SPEEDS } from "./ai_models.ts";
import { connectionModel } from "./connections.ts";
import { effortsOf } from "./efforts.ts";

export function chipCatalog(models: readonly AiModel[]): AiChipModel[] {
  return models.filter(model => !model.off && !model.fast && model.refused === undefined).map(model => ({
    model: model.id, name: model.name, efforts: model.efforts, speeds: SPEEDS.filter(speed => model.speeds?.includes(speed)),
    ...(model.connection === undefined ? {} : { connection: model.connection }),
  }));
}

export function chipError(chip: ModelChip, models: readonly AiChipModel[]): string | undefined {
  const model = models.find(entry => entry.model === chip.model);
  if (!model) return `${connectionModel(chip.model)?.model ?? chip.model} isn't available in this workspace.`;
  if (chip.effort && !model.efforts.includes(chip.effort)) return `${model.name} doesn't offer ${chip.effort} effort.`;
  if (chip.speed && !model.speeds.includes(chip.speed)) return `${model.name} doesn't offer ${chip.speed} speed here.`;
}

const level = (chip: ModelChip) => chip.effort ?? defaultEffortOf(chip.model);
const label = (chip: ModelChip) => `${chip.model} ${effortsOf(chip.model).length ? level(chip) : `(no reasoning control; omit reasoning, use reviewer effort ${defaultEffortOf(chip.model)})`} ${chip.speed ?? "standard"}`;

export function unambiguousChips(sets: ModelChip[][]): ModelChip[] | undefined {
  const first = sets[0] ?? [];
  return sets.every(set => set.length === first.length && set.every(chip => !chipMismatch(first, chip)) && first.every(chip => !chipMismatch(set, chip))) ? first : undefined;
}

export function chipMismatch(chips: readonly ModelChip[], pick: ModelChip): string | undefined {
  if (!chips.length || chips.some(chip => chip.model === pick.model && level(chip) === level(pick) && chip.speed === pick.speed)) return;
  return `${pick.model ? label(pick) : "The default pick"} isn't one of the person's model chips. Choose ${chips.map(label).join(" or ")}.`;
}

export function chipInstructions(chips: readonly ModelChip[]): string {
  if (!chips.length) return "";
  return `Model chips in order: ${chips.map(label).join(", ")}. Follow the sentence to assign them. Set requestedBy to this message id when briefing, including when steering an existing order before spawning. For a new review request on an existing PR, set review_plan.requestedBy to this message id. Every spawn and reviewer must match one exactly: model, reasoning (reviewer: effort) and speed. Omit speed for standard.`;
}
