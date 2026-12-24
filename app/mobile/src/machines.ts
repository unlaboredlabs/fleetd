// What the phone still says about machines and Tailscale, now that their pages are the desktop's: how long a share link
// keeps fleetd's computer running (Chat), and how long Tailscale's Connect may take (the first run's Tailscale row, Anthropic).
import type { Machine, TailnetState } from "../../desktop/src/shared/contracts";
import { noneOwn } from "./desktop";

export { keptRunning } from "../../desktop/src/shared/providers";

/** Whether the team has no machine of its own, only fleetd's computers: what names or asks for one is left out. A list
 * still empty says nothing yet. */
export const oursOnly = (machines: readonly Pick<Machine, "machineId" | "runner">[]): boolean =>
  machines.length > 0 && noneOwn(Object.fromEntries(machines.map((m) => [m.machineId, m])));

/** How long Connect may take on the hub: a first one downloads Tailscale (2 min at most), starts it (15 s) and waits for
 * its sign-in page (30 s). */
export const CONNECT_WAIT_MS = 180_000;

/** Whether the hub waits on a sign-in or an approval: the screen reads its state again meanwhile. */
export const tailnetWaiting = (s: TailnetState | undefined): boolean => s?.status === "login" || s?.status === "approve" || s?.status === "starting";
