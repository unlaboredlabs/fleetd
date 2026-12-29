import type { AiPreset, ModelChip } from "fleetd/contracts";
import { defaultEffortOf, pinned, speedFlags } from "fleetd/shared/ai_models";
import type { Clock } from "fleetd/shared/clock";
import { isConnectionModel } from "fleetd/shared/connections";
import { effortsOf } from "fleetd/shared/efforts";
import { ToolError } from "fleetd/shared/errors";
import { chipCatalog, chipError } from "fleetd/shared/model_chips";
import { type Call, isHuman, requireRole, type Tx } from "../area.ts";
import type { ServedModels } from "./models.ts";
import { offered, profileFor } from "./picks.ts";

export const AI_CHIPS = "ai_chips";

export async function chipModels({ tx, caller }: Call, served: ServedModels) {
  requireRole(caller, "read");
  return { models: chipCatalog(await offered(tx, served)) };
}

export async function checkChips(tx: Tx, chips: readonly ModelChip[], served?: ServedModels) {
  const models = chipCatalog(await offered(tx, served));
  for (const chip of chips) {
    const why = chipError(chip, models);
    if (why) throw new ToolError("invalid", why, "Choose an available model, effort and speed.");
  }
}

export async function chipProfile(tx: Tx, clock: Clock, pick: ModelChip, served?: ServedModels) {
  const chip = { model: pick.model, effort: pick.effort ?? defaultEffortOf(pick.model), speed: pick.speed };
  // An added endpoint's model takes its own levels, which a start on it goes by: no level asked is none to refuse.
  const noEffort = isConnectionModel(chip.model) ? pick.effort === undefined : !effortsOf(chip.model).length && chip.effort === defaultEffortOf(chip.model);
  await checkChips(tx, [noEffort ? { model: chip.model, speed: chip.speed } : chip], served);
  const runs = pinned({ model: chip.model, reasoning: chip.effort, ...speedFlags(chip.speed) }, true);
  return { chip, profile: await profileFor(tx, clock, runs) };
}

function owner({ caller }: Call, role: "read" | "operate") {
  requireRole(caller, role);
  if (!isHuman(caller) || !caller.person) throw new ToolError("forbidden", "Only a person can use their model presets.");
  return caller.person.personId;
}

function presetName(value: string) {
  const name = value.trim();
  if (!name || [...name].length > 64 || /[\r\n]/u.test(name)) throw new ToolError("invalid", "Give the preset a name of 1 to 64 characters on one line.");
  return name;
}

export async function presetsGet(call: Call) {
  const person = owner(call, "read");
  const presets = await call.tx<{ preset: AiPreset }[]>`
    select jsonb_strip_nulls(jsonb_build_object('name', name, 'model', model, 'effort', effort, 'speed', speed)) as preset
      from ai_presets where person_id = ${person} order by name`;
  return { presets: presets.map(({ preset }) => preset) };
}

function changed(rows: Promise<unknown[]>) {
  return rows.then((saved) => {
    if (!saved.length) throw new ToolError("not_found", "No preset with that name.");
  }, (error) => {
    if (error.errno === "23505") throw new ToolError("invalid", "You already have a preset with that name.");
    throw error;
  });
}

export async function presetAdd(call: Call, input: AiPreset, served: ServedModels) {
  const person = owner(call, "operate");
  const name = presetName(input.name);
  await checkChips(call.tx, [input], served);
  await changed(call.tx`insert into ai_presets (person_id, name, model, effort, speed)
    values (${person}, ${name}, ${input.model}, ${input.effort ?? null}, ${input.speed ?? null}) returning name`);
  return presetsGet(call);
}

export async function presetRename(call: Call, input: { name: string; newName: string }) {
  const person = owner(call, "operate");
  await changed(call.tx`update ai_presets set name = ${presetName(input.newName)} where person_id = ${person} and name = ${presetName(input.name)} returning name`);
  return presetsGet(call);
}

export async function presetDelete(call: Call, input: { name: string }) {
  const person = owner(call, "operate");
  await changed(call.tx`delete from ai_presets where person_id = ${person} and name = ${presetName(input.name)} returning name`);
  return presetsGet(call);
}
