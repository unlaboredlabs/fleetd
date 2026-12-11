// Where a person finds a setting, as the app they use names it: the admins' group of Settings is Workspace, on a
// self-hosted workspace and on a fleetd cloud one alike (the apps' app/desktop/src/shared/settingsPages.ts). fleetd's
// own lines (a refusal's fix, a lead's line, a doctor's check) take the group from here, never write it.
// fleetd/test/settings_paths.test.ts holds every line to it.

export type SettingsFlavour = "hub" | "team";

/** fleetd cloud calls it as it starts. The group was "Team" there and "Hub" here; both are now "Workspace". */
export const setSettingsFlavour = (_to: SettingsFlavour): void => {};

/** The admins' group of Settings. */
export const adminGroup = (): string => "Workspace";

/** "Settings › Workspace", then each part: `settingsPath("Machines")` is "Settings › Workspace › Machines". */
export const settingsPath = (...parts: string[]): string => ["Settings", adminGroup(), ...parts].join(" › ");

/**
 * A bot's own page: "Settings › Bots › <bot>", then one of its tabs (Agents, Instructions & memory, Automations, Vault)
 * or a row of the Bot tab it opens on (Repos, Environment variables, Payments). The desktop app and the web app show
 * it alike. `bot` is its name; without one, "this bot", as its lead reads it.
 */
export const botSettingsPath = (bot: string | undefined, ...parts: string[]): string => ["Settings", "Bots", bot ?? "this bot", ...parts].join(" › ");

/**
 * Bots › All bots: the list of bots, and at its foot, for owners and admins, what every bot gets (the instructions,
 * skills and built-in prompts every bot's agents get before a bot's own).
 */
export const allBotsPath = (): string => ["Settings", "Bots", "All bots"].join(" › ");
