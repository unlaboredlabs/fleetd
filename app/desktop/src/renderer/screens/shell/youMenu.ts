// The account menu's lines (You.tsx, HubStatus.tsx; W607). All being well a hub is one line: a dot and its name. What
// is off is one more line each, in plain words, with the one thing to do about it: the link (can't reach it, it
// refused the key, not paired), an update to take or one that didn't go in, and for an admin a machine that is
// offline, the hosted provider while it isn't ready (its row's words, opening its row) and setup steps left. A member never reads an admin's line; where the problem is theirs too, the line ends
// in who to ask instead of an action. An update's line is the update status's own title and button (updates/quiet.ts),
// the words Settings › Hub › Machines › Updates says. This app's own update is one app's and one restart's, so it is a
// row of its own below the hubs (appLine), never one under each hub. The hub's address, Disconnect, versions and the setup steps themselves are
// in Settings (You › Hubs & devices, Hub › Machines › Updates, Hub › Setup guide), never here. Pure, so every state is unit-tested.
import type { DegradedCause, MachineStatus, SlotHosted } from "../../../shared/contracts";
import { hostedRow } from "../../../shared/hostedRow";
import { specOf } from "../../../shared/providers";
import { WORKSPACE_DELETED, type HubState } from "../../../shared/hub";
import { versionNumber, type UpdatesState } from "../../../shared/updates";
import { appStatus, clockAt, type Act, type Status } from "../updates/model";
import type { Quiet } from "../updates/quiet";
import { hubName, restartOf, wakeQuiet } from "./model";
import { onWeb } from "../../src/web";

/** A dot in its state's colour; `ring`: the dot opened while the hub restarts; `update`: an update to take. */
/** `accent`: an update there to take, the small dot your picture carries for it. */
export type LineMark = "success" | "warning" | "danger" | "quiet" | "ring" | "update" | "accent";

/** What a click on a line does. */
export type LineDoes =
  | { readonly to: "hubs" }
  | { readonly to: "accounts" }
  | { readonly to: "pair" }
  | { readonly to: "retry" }
  | { readonly to: "setup" }
  | { readonly to: "start" }
  | { readonly to: "machines"; readonly machineId?: string }
  /** The hosted provider's row in Hub › Machines; `retry`: test its key first, which has it tried again at once. */
  | { readonly to: "hosted"; readonly retry?: string }
  | { readonly to: "updates" }
  | { readonly to: "update"; readonly act: Act };

export interface MenuLine {
  readonly key: "hub" | "update" | "machines" | "hosted" | "setup" | "start" | "app";
  readonly mark: LineMark;
  readonly text: string;
  /** The hub's or machine's name in `text`, the one part the row may cut short when it is long; never what is wrong. */
  readonly name?: string;
  /** What a click does; a line without it is only read. */
  readonly does?: LineDoes;
  /** The action in a word or two, at the line's end ("Retry"). The hub's own line, all being well, has none. */
  readonly action?: string;
  /** A quiet word at the line's end instead: where an update stands, or who to ask. */
  readonly aside?: string;
}

export interface MenuMachine {
  readonly machineId: string;
  readonly name: string;
  readonly status: MachineStatus;
  /** The hub's own runner for hosted sandboxes, named as a plural ("Hosted sandboxes"). */
  readonly runner?: boolean | undefined;
  readonly degradedCause?: DegradedCause | undefined;
  readonly degradedReason?: string | undefined;
}

export interface MenuInput {
  readonly hub: HubState;
  /** The hub's name as the person gave it, with several hubs; null with one, named by its host. */
  readonly label: string | null;
  readonly quiet: Quiet | null;
  readonly admin: boolean;
  /** Undefined until the hub's machines are known. */
  readonly machines: readonly MenuMachine[] | undefined;
  /** The connected hosted providers as the slot board has them now (their live count and trouble). */
  readonly hosted?: readonly SlotHosted[] | undefined;
  /** Required setup steps left; 0 for a member. */
  readonly setupLeft: number;
  /** Get started's steps left on a fleetd cloud team in the web app (screens/start); 0 elsewhere. */
  readonly startLeft?: number;
  readonly now: number;
  /** The clock's zone, for tests; the person's own otherwise. */
  readonly timeZone?: string;
  /** A fleetd cloud workspace of the account's (not one paired with a code): a refused key is signed in again. */
  readonly cloud?: boolean;
}

const ASK = "Ask an admin";

const plural = (n: number, one: string, many: string): string => `${String(n)} ${n === 1 ? one : many}`;

/** The hub's own line: its name beside a dot while connected, else what is wrong with the link and what to do. */
export const hubLine = (hub: HubState, label: string | null, quiet: Quiet | null, now: number, timeZone?: string, cloud = false): MenuLine => {
  const line = { key: "hub" } as const;
  if (hub.phase === "unpaired") {
    const pair = { action: "Pair", does: { to: "pair" } } as const;
    return label === null ? { ...line, mark: "quiet", text: "Not paired with a workspace", ...pair } : { ...line, mark: "quiet", text: `${label} isn't paired`, name: label, ...pair };
  }
  const name = label ?? (hub.hub === "" ? "the workspace" : hubName(hub.hub));
  const named = { ...line, name };
  // On the web a key comes with the sign-in, so a refused one is signed in again (HubStatus).
  // Its workspace was deleted (fleetd cloud's final close): nothing to sign in to again, only to remove from here.
  if (hub.phase === "refused" && hub.message === WORKSPACE_DELETED) return { ...named, mark: "danger", text: `${name} was deleted`, does: { to: "hubs" } };
  // A fleetd cloud workspace's key came with the account's sign-in: on the desktop too it is signed in again (Settings ›
  // fleetd account), never paired with a code.
  if (hub.phase === "refused" && cloud && !onWeb()) return { ...named, mark: "danger", text: `${name} ended this app's sign-in`, action: "Sign in again", does: { to: "pair" } };
  if (hub.phase === "refused") return { ...named, mark: "danger", text: `${name} no longer accepts this app’s key`, action: onWeb() ? "Sign in again" : "Pair again", does: { to: "pair" } };
  const hubs = { does: { to: "hubs" } } as const;
  if (hub.phase === "live") {
    // An update going on or just in is a quiet word here, never a line of its own.
    const at = quiet?.note?.at;
    const aside = quiet?.kind === "updating" ? "Updating…" : quiet?.kind === "updated" ? (at === undefined ? "Updated" : `Updated ${clockAt(at, timeZone)}`) : undefined;
    return { ...named, mark: "success", text: name, ...(aside === undefined ? {} : { aside }), ...hubs };
  }
  // A restart isn't an outage while it is short (an update's for 2 minutes): the dot opens to a ring.
  const restart = restartOf(hub, now);
  if (restart !== null && restart.phase !== "outage") {
    if (restart.phase === "long") return { ...named, mark: "ring", text: `${name} is still updating`, action: "Retry", does: { to: "retry" } };
    return { ...named, mark: "ring", text: name, aside: restart.to === null ? "Restarting…" : "Updating…", ...hubs };
  }
  // Back from a sleep, the first seconds of the reconnect are no outage either.
  if (wakeQuiet(hub, now)) return { ...named, mark: "quiet", text: name, aside: "Reconnecting…", ...hubs };
  // The first dial is the usual start. From the second on it is out of reach, in the same words between attempts and
  // during one, so the line doesn't flip on every redial.
  if (hub.phase === "connecting" && hub.attempt <= 1) return { ...named, mark: "quiet", text: `Connecting to ${name}…`, ...hubs };
  if (hub.phase === "connecting") return { ...named, mark: "warning", text: `Can't reach ${name}`, aside: "Trying…" };
  return { ...named, mark: "warning", text: `Can't reach ${name}`, action: "Retry", does: { to: "retry" } };
};

/**
 * An update that needs someone: one to take, or one that didn't go in, in the status's own title with its one button.
 * One going on or just in is the hub's line's.
 */
export const updateLine = (quiet: Quiet | null): MenuLine | null => {
  const note = quiet?.note;
  if (note === null || note === undefined || (quiet?.kind !== "failed" && quiet?.kind !== "available")) return null;
  const line = { key: "update", mark: quiet.kind === "failed" ? "danger" : "update", text: note.title } as const;
  if (note.action !== undefined) return { ...line, action: note.action.label, does: { to: "update", act: note.action.act } };
  // Nothing to press from here: an admin's page says which machine and what to do, and anyone else is told who to ask.
  if (note.details) return { ...line, action: "Open", does: { to: "updates" } };
  return quiet.kind === "failed" ? { ...line, aside: ASK } : null;
};

/** Whether a hub's lines offer its whole update (Update, Try again), which ends in this app's own restart. */
export const offersWhole = (lines: readonly MenuLine[]): boolean => lines.some((l) => l.does?.to === "update" && l.does.act === "update");

/**
 * This app's own update, the menu's one row of it whatever hubs it is paired with: one to take or one that didn't go
 * in, in the status's own title with its one button, and one going on in its title alone. One to take waits while a
 * hub offers its `whole` update, which takes this app's too. Null on the web, which has none.
 */
export const appLine = (state: UpdatesState | null, whole = false): MenuLine | null => {
  const said = state === null ? null : appStatus(state);
  if (said === null || (said.kind !== "available" && said.kind !== "updating" && said.kind !== "failed")) return null;
  if (whole && said.kind === "available") return null;
  const line = { key: "app", mark: said.kind === "failed" ? "danger" : "update", text: said.title } as const;
  return said.action === undefined ? line : { ...line, action: said.action.label, does: { to: "update", act: said.action.act } };
};

/**
 * An update this person can take now, as the Updates page offers it (the hub's whole update for an owner or admin,
 * else this app's own): one row naming the version it brings, "Update to 0.9.4", whose press is the page's button.
 * Null while there is none to take.
 */
export const updateToLine = (status: Status | null): MenuLine | null => {
  if (status?.kind !== "available" || status.action === undefined || status.to === undefined) return null;
  return { key: "app", mark: "accent", text: `Update to ${versionNumber(status.to)}`, does: { to: "update", act: status.action.act } };
};

/**
 * Machines that need someone, for an admin: the one by name, opening its page, or how many. A member reads of them
 * only when none is online, since then nothing of theirs runs, in the Machines page's words: all offline, all degraded
 * (connected, but agents can't run there), or some of each. The hub's runner is no machine of the team's: its line is
 * the hosted provider's (`hostedLine`).
 */
export const machinesLine = (all: readonly MenuMachine[] | undefined, admin: boolean): MenuLine | null => {
  const line = { key: "machines", mark: "warning" } as const;
  const machines = all?.filter((m) => m.runner !== true);
  const off = machines?.filter((m) => m.status !== "online") ?? [];
  if (machines === undefined || off.length === 0) return null;
  if (!admin) {
    if (off.length < machines.length) return null;
    const text = off.every((m) => m.status === "offline") ? "All machines offline" : off.every((m) => m.status === "degraded") ? "All machines need a look" : "No machine online";
    return { ...line, text, aside: ASK };
  }
  const offline = off.every((m) => m.status === "offline");
  const [one] = off;
  if (off.length === 1 && one !== undefined) {
    return { ...line, text: `${one.name} ${offline ? "is offline" : "needs a look"}`, name: one.name, action: "Open", does: { to: "machines", machineId: one.machineId } };
  }
  return { ...line, text: `${String(off.length)} machines ${offline ? "offline" : "need a look"}`, action: "Open", does: { to: "machines" } };
};

/**
 * The hosted provider while it isn't ready, in the words its row says (shared/hostedRow.ts): "fleetd's computers:
 * <why>" with its fix's own button (Connect, Try again), opening its row; starting, a quiet line that marks nothing.
 * Ready, none. A member reads it only when the runner is all the team has, with who to ask instead of the button.
 */
export const hostedLine = (machines: readonly MenuMachine[] | undefined, hosted: readonly SlotHosted[] | undefined, admin: boolean): MenuLine | null => {
  const runner = machines?.find((m) => m.runner === true);
  const providers = hosted ?? [];
  if (runner === undefined && providers.length === 0) return null;
  // The provider in trouble, else the first; a runner with no provider on the board yet speaks for fleetd's computers.
  const at = providers.find((h) => h.trouble !== undefined) ?? providers[0];
  const p = { provider: at?.provider ?? "boat", connected: true, limit: at?.limit ?? 0, running: at?.running ?? 0, ...(at?.trouble ? { trouble: at.trouble } : {}) };
  const row = hostedRow(p, runner, at);
  if (row.state === "ready" || row.state === "off") return null;
  const name = specOf(p.provider).name;
  const open = { to: "hosted" } as const;
  if (!admin) {
    const alone = machines?.every((m) => m.runner === true) ?? false;
    return alone && row.state !== "starting" ? { key: "hosted", mark: "warning", text: row.line ?? `${name}: ${row.why ?? "they didn't start"}`, aside: ASK } : null;
  }
  if (row.state === "starting") return { key: "hosted", mark: "quiet", text: `${name} are starting…`, does: open };
  const text = row.line ?? `${name}: ${row.why ?? "they didn't start"}`;
  if (row.action === "connect") return { key: "hosted", mark: "warning", text, action: "Connect", does: { to: "accounts" } };
  if (row.action === "retry" || row.action === "test") return { key: "hosted", mark: "warning", text, action: "Try again", does: { to: "hosted", retry: p.provider } };
  return { key: "hosted", mark: "warning", text, action: "Open", does: open };
};

/** Setup steps left, an admin's to finish. */
export const setupLine = (left: number, admin: boolean): MenuLine | null =>
  admin && left > 0 ? { key: "setup", mark: "warning", text: `${plural(left, "setup step", "setup steps")} left`, action: "Finish", does: { to: "setup" } } : null;

/**
 * Get started's steps left, anyone's: a quiet row to come back to, never a warning, and no mark on your picture
 * (workMark reads only machines and setup).
 */
export const startLine = (left: number): MenuLine | null =>
  left > 0 ? { key: "start", mark: "quiet", text: "Finish setting up", aside: `${String(left)} left`, does: { to: "start" } } : null;

/** One hub's lines, its own first. What the hub alone can say (updates, machines, setup) shows only while it answers. */
export const menuLines = ({ hub, label, quiet, admin, machines, hosted, setupLeft, startLeft = 0, now, timeZone, cloud = false }: MenuInput): readonly MenuLine[] => {
  const own = hubLine(hub, label, quiet, now, timeZone, cloud);
  if (hub.phase !== "live") return [own];
  return [own, updateLine(quiet), hostedLine(machines, hosted, admin), machinesLine(machines, admin), setupLine(setupLeft, admin), startLine(startLeft)].filter((l) => l !== null);
};

/** What marks your avatar for one hub: the most pressing thing off, in a few words; null while all is well. */
export interface HubMark {
  readonly tone: "warning" | "danger";
  readonly why: string;
}

const marked = (line: MenuLine | undefined, of: string): HubMark | null =>
  line === undefined || (line.mark !== "warning" && line.mark !== "danger") ? null : { tone: line.mark, why: `${line.text}${of}` };

/**
 * The link's own mark, which anyone sees: a refused key, or a hub really out of reach (not the first dial, and not a
 * planned restart until it runs into an outage). Pure, so the frame reads it for every hub from its published state.
 */
export const linkMark = (hub: HubState, label: string | null, now = Date.now(), cloud = false): HubMark | null => marked(hubLine(hub, label, null, now, undefined, cloud), "");

/**
 * The mark of what else is off on a hub: its hosted provider, machines, then setup steps. An update says itself in the word under your
 * name, so it marks nothing. With several hubs the words name the hub.
 */
export const workMark = (lines: ReadonlyArray<MenuLine | null>, label: string | null): HubMark | null =>
  marked(lines.find((l) => l?.key === "hosted" || l?.key === "machines" || l?.key === "setup") ?? undefined, label === null ? "" : ` (${label})`);
