// What the frame shows, as plain view data: the sidebar's projects with their two marks, the home project, the
// connection line. Pure, so it is unit-tested. The rows are the data layer's (selectShownProjects), in its order.
import { WAKE_QUIET_MS, type HubState } from "../../../shared/hub";
import { RESTART_HOLD_MS } from "../../src/data/store";
import type { ProjectRow } from "../../src/data/selectors";
import type { ProjectKey } from "./routes";
import { rowLine, waitsOnYou, type Asked, type Block, type RowLine, type Waiting } from "../../../shared/rowLine";

/** A project row with the sidebar's two marks. */
export interface SidebarProject extends ProjectRow {
  /** What waits on you in it (shared/rowLine.ts waitsOnYou); undefined when nothing does. */
  readonly want: Waiting | undefined;
  /** What blocks it from outside its work, whoever can fix it. */
  readonly block: Block | undefined;
  /** The lead's chat has a message newer than the one you last saw there, or you marked it unread. */
  readonly unread: boolean;
  /** Its newest line (latest.ts): "You: ship it", "Asks for your approval"; empty while unknown or there is none. */
  readonly line: string;
  /** Its second line: what waits on you, else "Working…", else its lead's status line, else `line` (shared/rowLine.ts). */
  readonly say: RowLine;
  /** When you or the lead last wrote there (ISO; latest.ts `moved`), else when the chat or project last moved: the sidebar's order. */
  readonly at: string;
  /** You pinned it (pins.ts): on top, in your order, whatever moves. */
  readonly pinned: boolean;
  /** The section of yours it is in, by its id (sections.ts); undefined in none. A pinned one keeps it. */
  readonly section?: string | undefined;
}

/** The parts of an open request (requests_list) the marks count. */
export interface RequestIn extends Asked {
  readonly projectRef: ProjectKey;
  readonly kind: "secret" | "approval";
  readonly state: string;
  /** The person it waits on (requests_list's `for`); absent: anyone. */
  readonly for?: { readonly personId: string } | undefined;
}

/** What the rows' marks read besides the project rows. */
export interface MarksIn {
  readonly hiddenReplies?: ReadonlySet<string>;
  /** The hub's requests; undefined until read. Only open ones count. */
  readonly requests?: ReadonlyArray<RequestIn> | undefined;
  /** Status's blocked projects (status_get rows), by "machineId/projectId". */
  readonly blocked?: ReadonlyMap<string, Block> | undefined;
  /** This person is an owner or admin, who can fix what blocks a bot. */
  readonly admin?: boolean | undefined;
  /** The chat seq last seen per "machineId/projectId" (data/seen.ts). */
  readonly seen?: Readonly<Record<string, number>> | undefined;
  /** The chats you marked unread by hand, by "machineId/projectId". */
  readonly unread?: ReadonlySet<string> | undefined;
  /** The project on screen: unread only by hand. */
  readonly open?: ProjectKey | null | undefined;
  /** Each chat's newest line, by "machineId/projectId" (latest.ts). */
  readonly latest?: Readonly<Record<string, { readonly text: string; readonly at: string; readonly moved?: string | undefined; readonly person?: { readonly id: string; readonly name: string } | undefined; readonly waitsOn?: { readonly id: string; readonly name: string } | undefined }>> | undefined;
  /** Who you are on this hub (hub_info's me): your own lines say "You:", a teammate's their first name. */
  readonly me?: string | undefined;
  /** The names the hub's people go by now, by person id (admin/names.ts): a teammate's line says the current one. */
  readonly names?: ReadonlyMap<string, string> | undefined;
  /** When each chat's newest message, of any kind, was written, by "machineId/projectId": the order before a line is known. */
  readonly lastAt?: Readonly<Record<string, string | undefined>> | undefined;
  /** Your pinned chats, by "machineId/projectId". */
  readonly pins?: readonly string[] | undefined;
  /** Your sections of chats, in your order (sections.ts). */
  readonly sections?: ReadonlyArray<{ readonly id: string; readonly chats: ReadonlyArray<ProjectKey> }> | undefined;
}

const wantOf = ({ key, needsYou, stopped, toMerge }: ProjectRow, marks: MarksIn): Waiting | undefined => {
  // A teammate's card shows in the chat, but marks only their sidebar.
  const mine = (r: RequestIn) => r.for === undefined || marks.me === undefined || r.for.personId === marks.me;
  return waitsOnYou({
    needsYou,
    hidden: marks.hiddenReplies?.has(key),
    stopped,
    requests: marks.requests?.filter((r) => r.state === "open" && projectId(r.projectRef) === key && mine(r)),
    toMerge,
    block: marks.blocked?.get(key),
    admin: marks.admin === true,
  });
};

/** Undefined until the projects loaded (startup, and after every link drop): not "no projects". */
export const toSidebar = (rows: ReadonlyArray<ProjectRow> | undefined, marks: MarksIn = {}): ReadonlyArray<SidebarProject> | undefined => {
  const open = marks.open == null ? null : projectId(marks.open);
  // A chat is in the first section that names it, as the hub keeps it.
  const section = new Map<string, string>();
  for (const s of marks.sections ?? []) for (const c of s.chats) if (!section.has(projectId(c))) section.set(projectId(c), s.id);
  return rows?.map((r): SidebarProject => {
    const seen = marks.seen?.[r.key];
    const unread = marks.unread?.has(r.key) === true || (r.key !== open && r.lastSeq !== undefined && seen !== undefined && r.lastSeq > seen);
    const latest = marks.latest?.[r.key];
    const at = latest?.moved ?? (latest !== undefined && latest.at !== "" ? latest.at : undefined) ?? (marks.lastAt?.[r.key] ?? r.project.lastActivityAt);
    const by = latest?.person;
    const name = by === undefined ? "" : (marks.names?.get(by.id) ?? by.name);
    const who = by === undefined || latest?.text === "" ? "" : by.id === "" || by.id === marks.me || name === "" ? "You: " : `${name.split(/\s+/u)[0] ?? name}: `;
    const want = wantOf(r, marks);
    const block = marks.blocked?.get(r.key);
    const other = latest?.waitsOn !== undefined && marks.me !== undefined && latest.waitsOn.id !== marks.me ? latest.waitsOn : undefined;
    const line = other !== undefined ? `Waiting on ${marks.names?.get(other.id) ?? other.name}` : `${who}${latest?.text ?? ""}`;
    // "No messages yet" only for a chat known to hold none; one not read yet (offline, the first moment) holds its line's
    // place, empty, rather than say Idle and change as it is read.
    const newest = line !== "" ? line : r.lastSeq === 0 ? "No messages yet" : latest === undefined ? undefined : "";
    const say = rowLine({ stopped: r.stopped, waiting: want, block, notSent: r.notSent, start: r.start, leadWorking: r.leadWorking, status: r.status, newest, running: r.running });
    return { ...r, want, block, unread, line, say, at, pinned: marks.pins?.includes(r.key) === true, section: section.get(r.key) };
  });
};

/** The route of a sidebar project. */
export const routeOf = (p: SidebarProject): ProjectKey => ({ machineId: p.project.machineId, projectId: p.project.projectId });

/**
 * The next project after `current` (a row's key) that wants you, in sidebar order and wrapping; null when no other one
 * does. Generic over the row, so the frame steps through every hub's rows at once (Shell.tsx).
 */
export const nextWanting = <P extends SidebarProject>(projects: ReadonlyArray<P>, current: string | null): P | null => {
  const at = current === null ? -1 : projects.findIndex((p) => p.key === current);
  for (let i = 1; i <= projects.length; i++) {
    const p = projects[(at + i) % projects.length];
    if (p !== undefined && p.want !== undefined && (at === -1 || p !== projects[at])) return p;
  }
  return null;
};

export const projectId = (key: ProjectKey): string => `${key.machineId}/${key.projectId}`;

/** The project before or after `current` (a row's key) in the sidebar, wrapping; the first (or last) when none is open. */
export const stepProject = <P extends SidebarProject>(projects: ReadonlyArray<P>, current: string | null, by: 1 | -1): P | null => {
  if (projects.length === 0) return null;
  const at = current === null ? -1 : projects.findIndex((p) => p.key === current);
  const p = at === -1 ? (by === 1 ? projects[0] : projects.at(-1)) : projects[(at + by + projects.length) % projects.length];
  return p ?? null;
};

/**
 * Where `#/` goes: the project you last had open (its row's key) when it still exists, else the first in the sidebar;
 * null when there are no projects (the frame offers to add one).
 */
export const homeProject = <P extends SidebarProject>(projects: ReadonlyArray<P>, last: string | null): P | null =>
  projects.find((x) => x.key === last) ?? projects[0] ?? null;

/** An update's restart that runs longer than this gets the main area's one line (updates/RestartLine). */
export const LONG_RESTART_MS = 30_000;
/** And one longer than this is an outage: the offline banner, as for any lost link. */
export const OUTAGE_MS = 120_000;

export type RestartPhase = "quiet" | "long" | "outage";

export interface Restart {
  readonly phase: RestartPhase;
  readonly since: number;
  /** The build an update restarts into; null for a restart or stop that isn't an update. */
  readonly to: string | null;
}

/**
 * Where a restart stands: null when the hub didn't close to restart (connected, or any other drop). An update's is
 * quiet for 30 s, then long until 2 minutes; any other restart or stop is quiet only while the screens hold what they
 * showed (RESTART_HOLD_MS), then an outage like any lost link.
 */
export const restartOf = (hub: HubState, now: number): Restart | null => {
  if ((hub.phase !== "connecting" && hub.phase !== "retrying") || hub.restarting === undefined) return null;
  const away = now - hub.restarting;
  const to = hub.updatingTo ?? null;
  const phase = to === null ? (away < RESTART_HOLD_MS ? "quiet" : "outage") : away < LONG_RESTART_MS ? "quiet" : away < OUTAGE_MS ? "long" : "outage";
  return { phase, since: hub.restarting, to };
};

/** The link is being dialled again after a wake, and it hasn't been WAKE_QUIET_MS yet: nothing says it's away. */
export const wakeQuiet = (hub: HubState, now: number): boolean =>
  (hub.phase === "connecting" || hub.phase === "retrying") && hub.waking !== undefined && now - hub.waking < WAKE_QUIET_MS;

/** `http://100.64.0.1:4790/` → `100.64.0.1:4790`. */
const host = (hub: string): string => hub.replace(/^[a-z]+:\/\//iu, "").replace(/\/.*$/u, "");

/**
 * What the sidebar calls a hub: the first label of its host (`https://devbox.example.ts.net:4790` → `devbox`). An
 * address has no such label, so it stays whole, without its port (`100.64.0.1`, `[fd7a::1]`).
 */
export const hubName = (hub: string): string => {
  const h = host(hub);
  if (h.startsWith("[")) return h.slice(0, h.indexOf("]") + 1);
  const bare = h.replace(/:\d*$/u, "");
  if (/^\d+(?:\.\d+){3}$/u.test(bare)) return bare;
  return bare.split(".")[0] ?? bare;
};
