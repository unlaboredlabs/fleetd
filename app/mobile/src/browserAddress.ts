// Settings › Browser Address on the phone (screens/BrowserAddress.tsx), as the desktop's page (admin/BrowserAddress.tsx):
// where a fleetd cloud workspace's browsers on fleetd's computers go out. Off, Through my computer (one of the workspace's
// own machines) or My own proxy (a URL an admin pastes, sealed here to the workspace's key before it leaves the phone).
// The words and the URL's check are the desktop's (shared/browserAddress.ts); nothing here keeps or shows its password.
import type { BrowserEgressSetInput, BrowserEgressState } from "../../desktop/src/shared/contracts";
import { choiceOf, EGRESS_CHOICES, type EgressChoice, proxyShown, proxyUrlProblem } from "../../desktop/src/shared/browserAddress";
import type { HubError } from "../../desktop/src/shared/hub";
import { ago } from "../../desktop/src/shared/workspaces";

/** Whether Settings has the row: a fleetd cloud workspace, for its owners and admins. A self-hosted one's browsers run
 * on its own machines. */
export const browserAddressShown = (hub: { cloud?: boolean | undefined }, admin: boolean | undefined): boolean => hub.cloud === true && admin === true;

/** The choice's words, as the desktop's picker says them. */
export const choiceWords = (choice: EgressChoice): string => EGRESS_CHOICES.find((c) => c.value === choice)?.label ?? "fleetd's computers";

/** What the page shows as the choice: the one picked and not yet saved, else the one kept. */
export const shownChoice = (state: BrowserEgressState, picked: EgressChoice | null): EgressChoice => picked ?? choiceOf(state);

/** A computer as the sheet lists it: an offline one says so. */
export const machineWords = (m: { name: string; online: boolean }): string => (m.online ? m.name : `${m.name} (offline)`);

/** Why the page can't be read, in plain words: a workspace from before the tools says so plainly. */
export const readWords = (error: Pick<HubError, "code" | "message">): string =>
  error.code === "not_found" ? "This workspace can't send browser traffic through another address yet." : `Couldn't load where browser traffic goes: ${error.message}`;

/**
 * The change that sends the browsers through the proxy at `url`, sealed by `seal` to the workspace's key; or why not,
 * in plain words. The URL itself is only in what `seal` returns.
 */
export function proxyChange(url: string, hubBoxKey: string, seal: (value: unknown, key: string) => string | null): { ok: true; input: BrowserEgressSetInput } | { ok: false; problem: string } {
  const problem = proxyUrlProblem(url);
  if (problem !== undefined) return { ok: false, problem };
  const proxySealed = seal({ url: url.trim() }, hubBoxKey);
  if (proxySealed === null) return { ok: false, problem: "The workspace's encryption key didn't arrive, so nothing was sent. Try again." };
  return { ok: true, input: { mode: "proxy", proxySealed } };
}

/** The line under the proxy's field: the one kept now, or what to paste. */
export const proxyLine = (state: BrowserEgressState): string =>
  choiceOf(state) === "proxy" && state.proxy !== undefined
    ? `Using ${proxyShown(state.proxy)}. Paste a new URL to change it.`
    : "Paste its URL with the user name and password, starting with http://, https:// or socks5://. It's stored encrypted, and its password is never shown again.";

/** When it was last changed and by whom, as Last Changed says it; undefined when the workspace doesn't say. */
export function changedWords(state: Pick<BrowserEgressState, "changedAt" | "changedBy">, nowMs: number): string | undefined {
  const at = state.changedAt === undefined ? NaN : Date.parse(state.changedAt);
  if (Number.isNaN(at)) return undefined;
  return state.changedBy === undefined ? ago(at, nowMs) : `${ago(at, nowMs)} by ${state.changedBy}`;
}
