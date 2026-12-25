// Where a person finds a setting, as the app they use names it: the admins' group of Settings is Workspace, on a
// self-hosted workspace and on a fleetd cloud one alike (the apps' app/desktop/src/shared/settingsPages.ts). fleetd's
// own lines (a refusal's fix, a lead's line, a doctor's check) take the group from here, never write it.
// scripts/settings-paths.test.ts checks the directions against the sidebar.

// A sign-in failure can reach the phone, where Settings has no AI & models page. "On a computer" is the desktop app or,
// on fleetd cloud, the web app too: a self-hosted workspace has no web app, so no line here may name one.
export const AI_SETTINGS = "Settings › AI & models on a computer";
export const GROK_SETTINGS = "Settings › AI & models › Providers › Grok Build on a computer";

export type SettingsFlavour = "hub" | "team";

/** fleetd cloud calls it as it starts. The group was "Team" there and "Hub" here; both are now "Workspace". */
export const setSettingsFlavour = (_to: SettingsFlavour): void => {};

/** The admins' group of Settings. */
export const adminGroup = (): string => "Workspace";

/** "Settings › Workspace", then each part: `settingsPath("Machines")` is "Settings › Workspace › Machines". */
export const settingsPath = (...parts: string[]): string => ["Settings", adminGroup(), ...parts].join(" › ");

/**
 * A bot's own page: "Settings › Bots › <bot>", then a page (General, Memory, Automations, Rules & access)
 * and optionally a row on that page. The desktop app and the web app show
 * it alike. `bot` is its name; without one, "this bot", as its lead reads it.
 */
export const botSettingsPath = (bot: string | undefined, ...parts: string[]): string => ["Settings", "Bots", bot ?? "this bot", ...parts].join(" › ");

export const allBotsPath = (): string => ["Settings", "Bots", "Bot defaults"].join(" › ");
