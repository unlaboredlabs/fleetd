// The pages of Settings by the names its index shows them (renderer/screens/settings/SettingsSheet.tsx takes its
// labels from here), and the admins' group. The tests' check of every "Settings › …" path a
// person reads is settingsPathCheck.ts, apart, so the app's first load carries none of it.

/** You: each person's own pages. */
export const YOU_PAGES = { general: "General", accounts: "Account", ai: "AI", memory: "Memory", vault: "Vault" } as const;

/**
 * The admins' group: Workspace, on a self-hosted workspace and a fleetd cloud one alike, one page per thing the
 * workspace connects or keeps. Setup guide is no page: its row opens the first run's guide again while steps are left.
 * What was a page of its own once is a part of one of these now (renderer/screens/settings/route.ts): Sign-in of
 * People, Share links, Updates, Route browser traffic and Move to the cloud of Machines, Billing a tab of Usage & billing (Delete
 * workspace at its foot), the vault key of Vault. Every bot is now Bots › Bot defaults.
 */
export const HUB_PAGES = {
  setup: "Setup guide",
  people: "People",
  connections: "Connections",
  machines: "Machines",
  usage: "Usage & billing",
  audit: "Audit log",
} as const;

export const ALL_BOTS = "All bots";
export const BOT_DEFAULTS = "Bot defaults";

export const allBotsPath = (): string => ["Settings", "Bots", BOT_DEFAULTS].join(" › ");

/** Move to the cloud (a self-hosted workspace's), at Machines' foot. */
export const MOVE_TO_CLOUD = "Move to the cloud";

/** The parts of Account a path may name. */
export const ACCOUNT_ROWS = ["Name", "fleetd account", "GitHub", "1Password", "Workspaces", "Your devices", "Pair a phone"] as const;

/** The admins' group of Settings as a hub's people see it: Workspace, self-hosted or on the cloud (fleetd's
 * shared/settings_path.ts says the same). `cloud` stays for the callers that once told the two apart. */
export const adminGroup = (_cloud: boolean): string => "Workspace";

/** "Settings › Workspace", then each part. The apps' lines take it from here (fleetd's, shared/settings_path.ts). */
export const settingsPath = (cloud: boolean, ...parts: string[]): string => ["Settings", adminGroup(cloud), ...parts].join(" › ");
