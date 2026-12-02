// The setup guide, opened again: Settings › Workspace › Setup guide, the You menu's Finish, and every link to the old
// Settings › Workspace › Setup open it. Setup holds no settings of its own: each step's control lives on its own page
// (Claude's key on Providers, the GitHub App on GitHub, machines on Machines, people on People), and the guide embeds
// that same control beside the step's words and Test. On a self-hosted workspace the guide is the first run's steps
// (#/setup, SetupScreen), the ones `fleetd init` walks too, which the workspace serves (setup_list). A fleetd cloud
// team serves none: its guide is Get started (screens/start), the cloud's own first run, opened `again` so it stays
// once every step is done.
import type { Screen } from "../shell/routes";
import { startScreen } from "../start/kept";

export const guideScreen = (hub: { readonly id: string; readonly cloud?: boolean | undefined }): Screen =>
  hub.cloud === true ? startScreen(hub.id, true) : { id: "setup", view: null, at: hub.id };

/** The Setup guide row's badge: how many steps are left, or Done once none is; nothing until that's known. */
export const guideBadge = (left: number | null): string | undefined => (left === null ? undefined : left > 0 ? `${String(left)} left` : "Done");
