// Disconnect on the phone, beside the account's Sign Out (Settings). A team's Delete Workspace is the desktop's and the
// web's.
import type { KeptHub } from "./cloud/account";

/**
 * Disconnect, beside the account's Sign Out: on a team that came with the signed-in account the two would do the same
 * (signing in again brings every team back), so Sign Out alone shows there. A self-hosted workspace, or a team paired
 * with a code while no account is signed in, keeps Disconnect: it leaves that one workspace.
 */
export const disconnectShown = (hub: Pick<KeptHub, "cloud">, signedIn: boolean): boolean => !(hub.cloud === true && signedIn);
