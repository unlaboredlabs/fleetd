// A cloud workspace as the workspace pickers say it: the desktop's (shell/WorkspaceRow.tsx: Move to the cloud's
// destinations, the picker after sign-in) and the phone's (screens/WorkspacePicker.tsx), in the same words as fleetd
// cloud's own web picker (fleetd-cloud src/web/pick.ts `ago`, `facts`, `ordered`). What a workspace is comes from GET
// /accounts/v1/team on its own address with this device's key there (AccountsTeamInfoOutput). Pure: no packages, so
// the phone reads it as it is.
import type { AccountsTeamInfoOutput } from "./contracts/contracts";

/** What a picker row says of a workspace: an older cloud answers the name alone, so the rest may be missing. */
export interface TeamInfo {
  readonly name: string;
  /** Its address, `acme.fleetd.dev`. */
  readonly address?: string | undefined;
  readonly bots?: number | undefined;
  readonly people?: number | undefined;
  /** When this person last used it; absent, not used yet. */
  readonly usedMs?: number | undefined;
  /** When this person joined it, or made it (`made`). */
  readonly joinedMs?: number | undefined;
  readonly made?: boolean | undefined;
}

/** What the facts line reads of a workspace. */
export type WorkspaceFactsInput = Omit<TeamInfo, "name" | "address">;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const plural = (n: number, one: string) => `${String(n)} ${one}${n === 1 ? "" : "s"}`;

/** How long ago `ms` was: "just now", "5 min ago", "3 hours ago", "yesterday", "4 days ago", "2 weeks ago", "3 months ago", "1 year ago". */
export function ago(ms: number, nowMs: number): string {
  const gone = Math.max(0, nowMs - ms);
  if (gone < 2 * MINUTE) return "just now";
  if (gone < HOUR) return `${String(Math.floor(gone / MINUTE))} min ago`;
  if (gone < DAY) return `${plural(Math.floor(gone / HOUR), "hour")} ago`;
  if (gone < 2 * DAY) return "yesterday";
  if (gone < 14 * DAY) return `${String(Math.floor(gone / DAY))} days ago`;
  if (gone < 60 * DAY) return `${String(Math.floor(gone / (7 * DAY)))} weeks ago`;
  if (gone < 365 * DAY) return `${String(Math.floor(gone / (30 * DAY)))} months ago`;
  return `${plural(Math.floor(gone / (365 * DAY)), "year")} ago`;
}

/**
 * The facts line, joined by " · ": "New and empty" or "N bots"; "Just you" or "N people"; "Used <ago>", else "Made <ago>"
 * or "Joined <ago>". What the workspace doesn't say is left out.
 */
export function workspaceFacts(w: WorkspaceFactsInput, nowMs: number): string {
  const parts: string[] = [];
  if (w.bots !== undefined) parts.push(w.bots === 0 ? "New and empty" : plural(w.bots, "bot"));
  if (w.people !== undefined) parts.push(w.people <= 1 ? "Just you" : `${String(w.people)} people`);
  if (w.usedMs !== undefined) parts.push(`Used ${ago(w.usedMs, nowMs)}`);
  else if (w.joinedMs !== undefined) parts.push(`${w.made === true ? "Made" : "Joined"} ${ago(w.joinedMs, nowMs)}`);
  return parts.join(" · ");
}

/**
 * The pickers' order, the web's: the one used last first, then those never used, those with bots before empty ones,
 * the one joined first first, then by name. A copy: the phone's engine has no toSorted.
 */
export function orderedWorkspaces<T extends TeamInfo>(list: readonly T[]): T[] {
  return [...list].sort(
    (a, b) =>
      (b.usedMs ?? -1) - (a.usedMs ?? -1) ||
      Number((b.bots ?? 0) > 0) - Number((a.bots ?? 0) > 0) ||
      (a.joinedMs ?? Infinity) - (b.joinedMs ?? Infinity) ||
      a.name.localeCompare(b.name),
  );
}

/**
 * The picker's own choice: the workspace the sign-in answered as last used (`AccountsSignInOutput.picked`), when it's
 * one listed, else the first in the pickers' order.
 */
export function preselected<T extends TeamInfo>(ordered: readonly T[], picked: (w: T) => boolean): T | undefined {
  return ordered.find(picked) ?? ordered[0];
}

const count = (v: unknown): number | undefined => (typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 1_000_000 ? v : undefined);
const time = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);

/** GET /accounts/v1/team's answer read leniently: what's odd is left out, as an older cloud's missing fields are. Null without a name. */
export function readTeamInfo(json: unknown): TeamInfo | null {
  if (typeof json !== "object" || json === null) return null;
  const o = json as Partial<Record<keyof AccountsTeamInfoOutput, unknown>>;
  if (typeof o.name !== "string" || o.name.trim() === "" || o.name.length > 200) return null;
  const address = typeof o.address === "string" && o.address.length > 0 && o.address.length <= 253 ? o.address : undefined;
  const [bots, people, usedMs, joinedMs] = [count(o.bots), count(o.people), time(o.usedMs), time(o.joinedMs)];
  return {
    name: o.name,
    ...(address === undefined ? {} : { address }),
    ...(bots === undefined ? {} : { bots }),
    ...(people === undefined ? {} : { people }),
    ...(usedMs === undefined ? {} : { usedMs }),
    ...(joinedMs === undefined ? {} : { joinedMs }),
    ...(typeof o.made === "boolean" ? { made: o.made } : {}),
  };
}
