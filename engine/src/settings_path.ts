// Where a person finds a setting, as a workspace's app names it: fleetd's own `settingsPath`, under the
// flavour of a team, set here as this module loads so a line built when a module loads names it too (src/instance.ts sets
// it again as it starts). Every "Settings › …" line the service writes for a person takes its group from here
// (test/settings_paths.test.ts), so it says what the app shows, never a group written out by hand.
import { AI_SETTINGS, allBotsPath, GROK_SETTINGS, setSettingsFlavour, settingsPath } from "fleetd/shared/settings_path";

setSettingsFlavour("team");

/** `allBotsPath`: Bots › Bot defaults, what every bot gets (the workspace-wide skills and built-in prompts). */
export { AI_SETTINGS, allBotsPath, GROK_SETTINGS, settingsPath };

/**
 * A bot's own page: "Settings › Bots › <bot>", then one of its tabs (General, Memory, Automations, Rules & access)
 * or a row of the Bot tab it opens on (Repos, Environment variables, Payments). The desktop app and the web app show
 * it alike. `bot` is its name; without one, "this bot", as its lead reads it.
 */
export const botSettingsPath = (bot: string | undefined, ...parts: string[]): string => ["Settings", "Bots", bot ?? "this bot", ...parts].join(" › ");
