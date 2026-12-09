// The task profiles under each provider and a project's allowed ones, kept free of React: a profile's draft, what it
// checks before the hub does, and the calls it makes. Desktop and web show Models instead (modelsModel.ts); this stays
// for the phone's Agent Profiles screens (app/mobile/src/desktop.ts) until the phone drops them for the same picks.
import type { Effort, Profile, ProfileCreateInput, ProfileModel, ProfileUpdateInput } from "../../../shared/contracts";
import { byProvider, modelShort, providerOf, type AgentProviderId } from "../../../shared/agentProviders";
import { effortsOf, nearestBelow } from "../../../shared/efforts";

/** The name `spawn_agent` takes: as the hub checks it. */
const NAME = /^[a-z0-9][a-z0-9._-]{0,31}$/u;

export const EFFORT_WORD: Record<Effort, string> = { low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max" };

export interface ProfileDraft {
  readonly name: string;
  readonly model: string;
  readonly effort: Effort;
  readonly fast: boolean;
}

/** A new profile starts on the first of its provider's models, at high, not fast. */
export const newDraft = (models: ReadonlyArray<ProfileModel>): ProfileDraft => ({
  name: "",
  model: models[0]?.id ?? "claude-opus-5-5",
  effort: "high",
  fast: false,
});

export const draftOf = (p: Profile): ProfileDraft => ({ name: p.name, model: p.model, effort: p.effort, fast: p.fast });

/** Whether Claude Code offers fast mode on `model`. */
export const hasFast = (models: ReadonlyArray<ProfileModel>, model: string): boolean => models.some((m) => m.id === model && m.fast);

/** The reasoning levels `model` takes, lowest first: the hub's list for it, else (an older hub) the app's own. */
export const effortChoices = (models: ReadonlyArray<ProfileModel>, model: string): ReadonlyArray<Effort> =>
  models.find((m) => m.id === model)?.efforts ?? effortsOf(model);

/** The level `effort` runs at on `model`: itself, else the nearest below the model takes. */
export const effortOnModel = (models: ReadonlyArray<ProfileModel>, model: string, effort: Effort): Effort => nearestBelow(effortChoices(models, model), effort);

/** The models to pick from: the list, and the one a profile already runs on when the list lacks it. */
export const modelChoices = (models: ReadonlyArray<ProfileModel>, current: string | undefined): ReadonlyArray<ProfileModel> =>
  current === undefined || models.some((m) => m.id === current) ? models : [...models, { id: current, fast: false }];

/** A provider's models to pick from, for a profile under it: its own in the list, and the one the profile runs on. */
export const providerModels = (models: ReadonlyArray<ProfileModel>, provider: AgentProviderId, current: string | undefined): ReadonlyArray<ProfileModel> =>
  modelChoices(
    models.filter((m) => providerOf(m.id).id === provider),
    current,
  );

/** A model as a person reads it: its display name (Google's without the hub's "(Antigravity)"), else its id. */
export const modelWord = (models: ReadonlyArray<ProfileModel>, model: string): string => {
  const m = models.find((x) => x.id === model);
  return m === undefined ? model : modelShort(m);
};

/** One line under a profile's name: its model, effort and fast mode. */
export const runsLine = (models: ReadonlyArray<ProfileModel>, p: Pick<Profile, "model" | "effort" | "fast">): string =>
  `${modelWord(models, p.model)}${effortChoices(models, p.model).length > 0 ? ` · ${EFFORT_WORD[effortOnModel(models, p.model, p.effort)].toLowerCase()} effort` : ""}${p.fast ? " · fast" : ""}`;

/** What is wrong with the draft before the hub says it, and in which field, or nothing. `taken` are the other
 * profiles' names. */
export function problem(draft: ProfileDraft, taken: ReadonlyArray<string>): { field: "name"; text: string } | undefined {
  if (draft.name === "") return { field: "name", text: "Give it a name." };
  if (!NAME.test(draft.name)) return { field: "name", text: "Lowercase letters, digits, - _ and ., up to 32." };
  if (taken.includes(draft.name)) return { field: "name", text: `A profile is already named ${draft.name}.` };
  return undefined;
}

/** A draft as it is saved: a reasoning level the model takes, and fast mode only where the model has it. */
const settled = (models: ReadonlyArray<ProfileModel>, d: ProfileDraft): ProfileDraft => ({
  ...d,
  effort: effortOnModel(models, d.model, d.effort),
  fast: d.fast && hasFast(models, d.model),
});

export function createInput(models: ReadonlyArray<ProfileModel>, draft: ProfileDraft): ProfileCreateInput {
  const d = settled(models, draft);
  return { name: d.name, model: d.model, effort: d.effort, fast: d.fast };
}

/** Only what changed, so the hub keeps a refusal while the model stays; none when nothing did. */
export function updateInput(models: ReadonlyArray<ProfileModel>, saved: Profile, draft: ProfileDraft): ProfileUpdateInput | undefined {
  const d = settled(models, draft);
  const input: ProfileUpdateInput = {
    id: saved.id,
    ...(d.name !== saved.name ? { name: d.name } : {}),
    ...(d.model !== saved.model ? { model: d.model } : {}),
    ...(d.effort !== saved.effort ? { effort: d.effort } : {}),
    ...(d.fast !== saved.fast ? { fast: d.fast } : {}),
  };
  return Object.keys(input).length > 1 ? input : undefined;
}

/** The profile leads start on: the one marked for leads, else the default. */
export const leadOf = (profiles: ReadonlyArray<Profile>): Profile | undefined => profiles.find((p) => p.lead) ?? profiles.find((p) => p.default);

/** What Lead runs on says it falls back to while a profile is open for deleting: the default, when it is the lead's. */
export const deleteWords = (profile: Profile, defaultName: string | undefined): string =>
  profile.lead && defaultName !== undefined
    ? `Delete ${profile.name}? No bot allows it after, and leads switch back to ${defaultName} the next time they're idle.`
    : `Delete ${profile.name}? No bot allows it after.`;

/** project_set's `profiles` once `name` is checked or not: the allowed ones but the default. */
export function allowedAfter(allowed: ReadonlyArray<string>, defaultName: string | undefined, name: string, on: boolean): string[] {
  const rest = allowed.filter((n) => n !== defaultName && n !== name);
  return on ? [...rest, name].sort() : rest;
}

/** The profiles by their models' providers, each provider's in the order given, with its name to group them under. */
export const byProviderOf = (profiles: ReadonlyArray<Profile>): { profile: Profile; group: string }[] =>
  byProvider(profiles, (p) => p.model).flatMap((g) => g.items.map((profile) => ({ profile, group: g.provider.name })));

/**
 * Every profile picker's last entry (Lead model, Lead runs on, Default profile): Add profile…, which opens Providers,
 * where a profile is made under its provider. A picker lists profiles alone, never a bare model. Never a profile's
 * name, which can't start with "@".
 */
export const ADD_PROFILE = "@add-profile";
