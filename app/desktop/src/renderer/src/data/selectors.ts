// What the screens read. Everything that can go stale is derived here from the entities the store holds now: an
// agent's status comes from the live feed and a project's needs-you from the hub's chat state, never from a count the
// board cached when it was fetched.
//
// A list keeps what it last showed through a drop and a reconnect (store.ts `known`), and is undefined only until the
// reads it depends on first loaded; its screen says when it isn't live (react.tsx useNotLive). What only a fresh
// connection can say (whether a lead works, whether it can be stopped) is undefined without one.
//
// Selectors are memoized on the slices they read, so a component re-renders only when its inputs changed, and
// useSyncExternalStore sees a stable value between changes.
import type { AgentLane, LiveLane, Machine, MachineLive, PrRef, ProjectChatState, ProjectRef, ProjectSummary } from "../../../shared/contracts";
import type { AgentRow } from "../../../shared/contracts";
import type { HubError } from "../../../shared/hub";
import { chatItems, emptyChat, mineOf, notSent, retrying, type ChatItem, type ChatSend } from "./chat";
import { known, projectKey, settled, type DataState, type ProjectKey } from "./store";
import { stoppedOf } from "../../../shared/chatActivity";
import { leadLaneId } from "../../../shared/turnWords";
import { blockedStatus, leadRun, leadStart, startFailed, type LeadStart } from "../../../shared/wake";

export { leadLaneId };

/** The owner of states made without one (a test's literal state). */
const noOwner = {};

/**
 * Recomputes only when one of `inputs(state)` changed (by identity). Each store keeps its own last result (by the
 * state's `owner`): each hub has a store, and two read in turn must each get their own stable value back.
 */
const memo = <const I extends unknown[], R>(inputs: (s: DataState) => I, compute: (...args: NoInfer<I>) => R) => {
  const last = new WeakMap<object, { args: I; result: R }>();
  return (s: DataState): R => {
    const args = inputs(s);
    const owner = s.owner ?? noOwner;
    const held = last.get(owner);
    if (held?.args.length === args.length && held.args.every((a, i) => Object.is(a, args[i]))) return held.result;
    const result = compute(...args);
    last.set(owner, { args, result });
    return result;
  };
};

/** One selector per key (a project, an order id, a lane id), each memoized on its own. */
const perKey = <R>(make: (key: string) => (s: DataState) => R) => {
  const cache = new Map<string, (s: DataState) => R>();
  return (key: string): ((s: DataState) => R) => {
    let selector = cache.get(key);
    if (selector === undefined) {
      selector = make(key);
      cache.set(key, selector);
    }
    return selector;
  };
};

// Connection.

export type ConnectionView =
  | { readonly view: "unpaired" }
  | { readonly view: "refused"; readonly message: string }
  /** Connecting, retrying, or connected but not yet resynced: nothing can be read now. */
  | {
      readonly view: "skeleton";
      readonly hub: string;
      readonly reason?: string | undefined;
      /** What to do about it, as main words it; may hold `code` in backticks. */
      readonly fix?: string | undefined;
      readonly retryAt?: number | undefined;
    }
  | { readonly view: "live"; readonly hub: string };

export const selectConnection = memo(
  (s) => [s.hub, s.fresh],
  (hub, fresh): ConnectionView => {
    switch (hub.phase) {
      case "unpaired":
        return { view: "unpaired" };
      case "refused":
        return { view: "refused", message: hub.message };
      // A hub that closed to restart keeps the screens on what they held for a while (store.ts RESTART_HOLD_MS).
      case "retrying":
        return fresh ? { view: "live", hub: hub.hub } : { view: "skeleton", hub: hub.hub, reason: hub.reason, fix: hub.fix, retryAt: hub.retryAt };
      case "connecting":
        return fresh ? { view: "live", hub: hub.hub } : { view: "skeleton", hub: hub.hub };
      case "live":
        return fresh ? { view: "live", hub: hub.hub } : { view: "skeleton", hub: hub.hub };
    }
  },
);

// Lanes and the projects' work.


/**
 * A lane with its live values merged in. A finished lane keeps its own; the feed says no more about it. `endedAt`:
 * when the feed said it finished, its end time until the hub's own arrives.
 */
export const mergeLane = <L extends AgentLane>(lane: L, live: LiveLane | undefined, endedAt?: string): L => {
  if (live === undefined || settled(lane.status)) return lane;
  const spark = live.spark ?? lane.live?.spark;
  const ended = settled(live.status) && lane.endedAt === undefined && endedAt !== undefined ? { endedAt } : {};
  const merged = { ...lane, status: live.status, ...ended, live: spark === undefined ? live : { ...live, spark } };
  if (lane.status !== live.status) {
    delete merged.statusReason;
    delete merged.waitingSince;
  }
  return merged;
};

/** One project's work from the board: what the sidebar counts and the chat's live strip draws. */
export interface ProjectWork {
  /** Its orders' agents, live-merged, in the board's order; a lane two cards list is one agent. */
  readonly lanes: readonly AgentLane[];
  readonly prs: readonly PrRef[];
  /** Its orders' workstream ids. */
  readonly orders: readonly string[];
  /** The finished agents its orders' details list (order_get), which no card does. */
  readonly doneLanes: readonly AgentLane[];
}

const noWork: ProjectWork = { lanes: [], prs: [], orders: [], doneLanes: [] };

/** Every project's work; undefined until the board loaded. */
const selectWorkByProject = memo(
  (s) => [s.orders, s.live.lanes, s.live.ended, s.details],
  (orders, liveLanes, ended, details): Readonly<Record<ProjectKey, ProjectWork>> | undefined => {
    if (orders === undefined) return undefined;
    const out: Record<ProjectKey, { lanes: AgentLane[]; prs: PrRef[]; orders: string[]; doneLanes: AgentLane[] }> = {};
    const seen = new Set<string>();
    for (const card of Object.values(orders)) {
      const work = (out[projectKey(card.projectRef)] ??= { lanes: [], prs: [], orders: [], doneLanes: [] });
      for (const l of card.lanes) {
        if (seen.has(l.laneId)) continue;
        seen.add(l.laneId);
        work.lanes.push(mergeLane(l, liveLanes[l.laneId], ended[l.laneId]));
      }
      work.prs.push(...card.prs);
      work.orders.push(card.workstreamId);
      work.doneLanes.push(...(details[card.workstreamId]?.doneLanes ?? []));
    }
    return out;
  },
);

/** One project's work; undefined until the board loaded. */
export const selectProjectWork = perKey((key) =>
  memo(
    (s) => [selectWorkByProject(s)],
    (byProject): ProjectWork | undefined => (byProject === undefined ? undefined : (byProject[key] ?? noWork)),
  ),
);

/** An order's latest events, oldest first. */
export const selectOrderEvents = perKey((workstreamId) => (s: DataState) => s.orderEvents[workstreamId] ?? noEvents);
const noEvents: DataState["events"] = [];

/** The message a lane is writing, as streamed so far. */
export const selectLiveText = perKey((laneId) => (s: DataState) => s.live.text[laneId]);

// Fleet.

export interface MachineView {
  readonly machine: Machine;
  /** Load and running agents from the live feed, when it has the machine. */
  readonly live?: MachineLive | undefined;
}

/**
 * The machine as the live feed has it now: its status and when the hub last heard from it (each heartbeat), which the
 * list's snapshot keeps from whenever it was read. A machine that dropped is offline since its last heartbeat, not
 * since the app last read the list (the Nov 26 sweep's "Offline since" three minutes early).
 */
export const withLive = (m: Machine, live: Pick<MachineLive, "status" | "asOf"> | undefined): Machine =>
  live === undefined ? m : { ...m, status: live.status, lastSeenAt: live.asOf };

export const selectMachines = memo(
  (s) => [known(s), s.machines, s.live.machines],
  (isKnown, machines, live): readonly MachineView[] | undefined =>
    !isKnown
      ? undefined
      : Object.values(machines)
      .map((machine) => {
        const now = live[machine.machineId];
        // The feed's status and last word are newer than the snapshot's when it has them.
        return { machine: withLive(machine, now), live: now };
      })
      .sort((a, b) => a.machine.name.localeCompare(b.machine.name)),
);

export const selectProjects = memo(
  (s) => [known(s), s.projects],
  (isKnown, projects) => (isKnown ? Object.values(projects).sort((a, b) => a.title.localeCompare(b.title)) : undefined),
);

/** The hub's clock now, from the live feed's skew. */
export const hubNow = (s: DataState, localNowMs: number): number => localNowMs + (s.live.skewMs ?? 0);

// The lead chats (A7).

const active = (status: AgentLane["status"]): boolean => status === "working" || status === "starting";

/** A project's state word: the sidebar dot and the Status row show this one, and the chat's top bar follows it. */
export type ProjectStateWord = "waiting_on_you" | "blocked" | "working" | "idle";

/**
 * The state word. Whether the lead waits on you comes only from the hub's chat state (ProjectChatState.needsYou),
 * so no two places can disagree on it. `rowState` is the Status row's own word (status_get): it adds
 * "blocked" (a cause outside the work) and a "working" the agents count can't see (PRs in review, CI or the
 * train), and its "waiting on you" never counts on its own.
 */
/**
 * Whether a chat waits on you (`me`, hub_info's): it needs someone, and you are among those it is for
 * (ProjectChatState.needsYouFor), or it says no one in particular, or who you are isn't known yet.
 */
export const waitsOnMe = (chat: ProjectChatState | undefined, me: string | undefined): boolean =>
  chat?.needsYou === true && (chat.needsYouFor === undefined || me === undefined || chat.needsYouFor.includes(me));

export const projectStateWord = (needsYou: boolean, working: boolean, rowState?: string): ProjectStateWord => {
  if (needsYou) return "waiting_on_you";
  if (rowState === "blocked") return "blocked";
  return working || rowState === "working" ? "working" : "idle";
};

export interface ProjectRow {
  readonly key: ProjectKey;
  readonly project: ProjectSummary;
  /** The lead is waiting for the person's reply: the hub's chat state, the one source for it. */
  readonly needsYou: boolean;
  /** The project's changes that wait for a person to merge them (the chat state's `toMerge`). */
  readonly toMerge?: number | undefined;
  /** The state word without the Status row's own causes; the Status screen passes its row to projectStateWord. */
  readonly state: ProjectStateWord;
  /** The lead or any of the project's agents is at work. */
  readonly working: boolean;
  /** Agents at work, the lead not counted. */
  readonly running: number;
  /** The lead itself is mid-turn: its row says "Working…". */
  readonly leadWorking: boolean;
  /** Where the lead's start stands, as its chat says it (shared/wake.ts). */
  readonly start?: LeadStart | undefined;
  /** A message of yours in it didn't go. */
  readonly notSent?: boolean | undefined;
  /** The lead's own line on where things stand (the chat state's `status`), while no one wrote since. */
  readonly status?: string | undefined;
  /** Why it is stopped until a person acts on its model's account, for everyone who sees it. */
  readonly stopped?: string | undefined;
  /** The chat's newest message seq, when the hub has its chat state: the sidebar's unread mark. */
  readonly lastSeq?: number | undefined;
}

const leadLane = (lanes: DataState["live"]["lanes"], key: ProjectKey) => {
  const at = key.indexOf("/");
  return lanes[leadLaneId({ machineId: key.slice(0, at), projectId: key.slice(at + 1) })];
};

const leadState = (lanes: DataState["live"]["lanes"], key: ProjectKey, chat: ProjectChatState | undefined) => {
  if (chat?.leadWorking === false) return "idle";
  const lead = leadLane(lanes, key);
  return leadRun(chat?.leadWorking ?? (lead !== undefined && active(lead.status)), lead?.activity?.activity);
};

/** The sidebar's and status's projects, by title; undefined until loaded. */
const sameRow = (a: ProjectRow, b: ProjectRow): boolean =>
  a.project === b.project &&
  a.needsYou === b.needsYou &&
  a.stopped === b.stopped &&
  a.toMerge === b.toMerge &&
  a.running === b.running &&
  a.working === b.working &&
  a.leadWorking === b.leadWorking &&
  a.start === b.start &&
  a.notSent === b.notSent &&
  a.status === b.status &&
  a.state === b.state &&
  a.lastSeq === b.lastSeq;

// The rows last handed out: a lane frame (4 Hz on the strip) that changes no row's fields hands back the same rows
// and the same list, so the sidebar and the chat's top bar don't re-render for it.
let lastRows: readonly ProjectRow[] | undefined;
/** The last rows of a fresh connection, for the moment after a reconnect before the board is read again. */
let lastLive: ReadonlyMap<ProjectKey, ProjectRow> = new Map();

export const selectProjectList = memo(
  (s) => [s.fresh, s.projects, s.chatStates, selectWorkByProject(s), s.live.lanes, s.me, s.chatSends],
  (fresh, projects, chats, work, liveLanes, me, sends): readonly ProjectRow[] | undefined => {
    if (!fresh || work === undefined) return (lastRows = undefined);
    const before = new Map((lastRows ?? []).map((r) => [r.key, r]));
    const rows = Object.entries(projects)
      .map(([key, project]): ProjectRow => {
        const running = (work[key] ?? noWork).lanes.filter((l) => l.role !== "lead" && active(l.status)).length;
        const chat = chats[key];
        const run = leadState(liveLanes, key, chat);
        const leadWorking = run === "working";
        const needsYou = waitsOnMe(chat, me);
        const working = running > 0 || leadWorking;
        const status = (run === "blocked" ? blockedStatus(leadLane(liveLanes, key)?.activity?.activity) : undefined) ?? chat?.status?.line;
        const start = leadStart(chat?.leadWorking ?? leadWorking, leadLane(liveLanes, key)?.activity?.activity);
        const row = { key, project, needsYou, toMerge: chat?.toMerge, running, working, leadWorking, start, notSent: notSent(mineOf(sends[key], me)), status, stopped: stoppedOf(chat)?.line, state: projectStateWord(needsYou, working, run === "blocked" ? run : undefined), lastSeq: chat?.lastSeq };
        const prior = before.get(key);
        return prior !== undefined && sameRow(prior, row) ? prior : row;
      })
      // A stable order (by title): rows must not move under the pointer, and ⌘1–9 keep their targets.
      .sort((a, b) => a.project.title.localeCompare(b.project.title) || a.key.localeCompare(b.key));
    const unchanged = lastRows?.length === rows.length && rows.every((r, i) => r === lastRows?.[i]);
    if (!unchanged) {
      lastRows = rows;
      lastLive = new Map(rows.map((r) => [r.key, r]));
    }
    return lastRows;
  },
);

/**
 * The sidebar's projects: the live rows, else the projects held from before (a drop, a reconnect not yet read
 * back, or the disk cache at launch). Held rows keep whether the lead waits on you and its newest message (for
 * unread); whether agents work they keep only while connected, since offline nobody knows. Undefined while nothing
 * is held.
 */
export const selectShownProjects = memo(
  (s) => [selectProjectList(s), s.fresh, s.projects, s.chatStates, s.me, s.chatSends],
  (live, fresh, projects, chats, me, sends): readonly ProjectRow[] | undefined => {
    if (live !== undefined) return live;
    const held = Object.entries(projects);
    if (held.length === 0) return undefined;
    return held
      .map(([key, project]): ProjectRow => {
        const needsYou = waitsOnMe(chats[key], me);
        const before = fresh ? lastLive.get(key) : undefined;
        const running = before?.running ?? 0;
        const working = before?.working ?? false;
        const leadWorking = before?.leadWorking ?? false;
        return { key, project, needsYou, toMerge: chats[key]?.toMerge, running, working, leadWorking, start: before?.start, notSent: notSent(mineOf(sends[key], me)), status: chats[key]?.status?.line, stopped: stoppedOf(chats[key])?.line, state: projectStateWord(needsYou, working), lastSeq: chats[key]?.lastSeq };
      })
      .sort((a, b) => a.project.title.localeCompare(b.project.title) || a.key.localeCompare(b.key));
  },
);

/**
 * When what is held was last current, while there is no fresh connection; undefined when live, when nothing is held,
 * and in the first connect's quiet seconds (DataState.starting), when the cache shows plainly.
 */
export const selectOfflineAsOf = (s: DataState): number | undefined => (s.fresh || s.starting ? undefined : s.asOf);

/** A screen's "Not live: reconnecting": no fresh connection, past the first connect's quiet seconds. */
export const selectNotLive = (s: DataState): boolean => !s.fresh && !s.starting;

const selectProjectRowMap = memo(
  (s) => [selectProjectList(s)],
  (rows): ReadonlyMap<ProjectKey, ProjectRow> | undefined => (rows === undefined ? undefined : new Map(rows.map((r) => [r.key, r]))),
);

/** One project's row: what the sidebar dot, the chat's top bar and the Status row read. */
export const selectProjectRow = perKey((key) =>
  memo(
    (s) => [selectProjectRowMap(s)],
    (map): ProjectRow | undefined => map?.get(key),
  ),
);

/** How many projects' leads wait on the person: the icon's number on a hub that keeps no read marks (shell/reads.ts). */
export const selectNeedsYouTotal = memo(
  (s) => [selectProjectList(s)],
  (rows): number | undefined => rows?.filter((r) => r.needsYou).length,
);

export const selectNeedsYou = perKey((key) => (s: DataState): boolean | undefined =>
  s.fresh && key in s.projects ? waitsOnMe(s.chatStates[key], s.me) : undefined,
);

/** Whether the project's lead is at work now: typing then steers it rather than starting a turn. */
export const selectLeadWorking = perKey((key) => (s: DataState): boolean | undefined =>
  s.fresh ? leadState(s.live.lanes, key, s.chatStates[key]) === "working" : undefined,
);

export const selectLeadParked = perKey((key) => (s: DataState): boolean =>
  s.fresh && !s.live.stale && leadLane(s.live.lanes, key)?.status === "parked",
);

/**
 * The lead at work as its chat shows it: live, or last known so while offline ("held": Stop shows, disabled, with
 * why). The composer's Stop and the island's glyph both read this one, so Stop never shows without the island saying
 * the lead works.
 */
export const selectLeadAtWork = perKey((key) => (s: DataState): "live" | "held" | undefined => {
  if (selectLeadParked(key)(s)) return "live";
  if (!s.fresh && s.chatStates[key]?.leadWorking !== true) return undefined;
  if (leadState(s.live.lanes, key, s.chatStates[key]) !== "working") return undefined;
  return s.fresh ? "live" : "held";
});

/**
 * The lead's turn waits on something outside it, not at a step: its start held or failed (a cloud team's billing, no
 * computer free) or the turn parked at Claude's usage limit. A message then waits for that, not for its next step.
 */
export const selectLeadHeld = perKey((key) => (s: DataState): boolean => {
  const lead = leadLane(s.live.lanes, key);
  const a = lead?.activity?.activity;
  return lead?.status === "parked" || startFailed(a) !== undefined;
});

/** The hub can stop a lead mid-turn: false until it said so on this connection. */
export const selectCanStop = (s: DataState): boolean => s.fresh && s.chatStop === true;

export interface ChatView {
  /** Oldest first. The lead's streaming message is the last hub item; the person's unsettled sends follow it. */
  readonly items: readonly ChatItem[];
  readonly hasOlder: boolean;
  readonly loadingOlder: boolean;
  readonly error?: HubError | undefined;
  /**
   * Shown from before this connection (a drop, a reconnect not yet read back, the disk cache): nothing pages, and it
   * is never shown as current, even once connected, until this connection's latest page lands.
   */
  readonly held: boolean;
  /** No fresh connection: nothing can be sent or answered now. */
  readonly offline: boolean;
  /** While held: when what is shown was last current. */
  readonly asOf?: number | undefined;
  /** Opened far back (chat.ts's window): what it shows is a part of the chat, with more after it or not. */
  readonly window?: { readonly at: string; readonly hasNewer: boolean; readonly loadingNewer: boolean } | undefined;
}

const noSends: readonly ChatSend[] = [];

/**
 * A project's chat for the message list: this connection's once its latest page loaded, else what it last showed
 * (held). Undefined while there is neither.
 */
export const selectChat = perKey((key) =>
  memo(
    (s) => [s.fresh, s.chats[key], mineOf(s.chatSends[key], s.me), s.asOf, s.chatWindows?.[key], retrying(s.chatStates[key])],
    (fresh, chat, sends, asOf, w, again): ChatView | undefined => {
      if (chat === undefined || (!chat.loaded && chat.cached !== true)) return undefined;
      const held = !fresh || !chat.loaded;
      if (w !== undefined) {
        // A window shows its own messages; the person's sends and the live ones are the chat's, at its end.
        return {
          items: chatItems({ ...emptyChat, messages: w.messages }, noSends),
          hasOlder: w.hasOlder,
          loadingOlder: w.loadingOlder,
          held: !fresh || w.held === true,
          offline: !fresh,
          asOf: !fresh || w.held === true ? asOf : undefined,
          window: { at: w.at, hasNewer: w.hasNewer, loadingNewer: w.loadingNewer },
        };
      }
      return {
        items: chatItems(chat, sends, again),
        hasOlder: chat.hasOlder,
        loadingOlder: chat.loadingOlder,
        error: chat.error,
        held,
        offline: !fresh,
        asOf: held ? asOf : undefined,
      };
    },
  ),
);

/** While a pin or search result holds the chat far back, the inbox still follows new messages and pending sends. */
export const selectWindowTail = perKey((key) =>
  memo(
    (s) => [s.chatWindows?.[key] === undefined ? undefined : s.chats[key], mineOf(s.chatSends[key], s.me), retrying(s.chatStates[key])],
    (chat, sends, again) => (chat === undefined ? undefined : chatItems(chat, sends, again)),
  ),
);

// The live agents view (A2): the hub's agents_list, each row merged with the live feed (the board subscription carries
// every lane, the leads' included), and one agent's work (agent_work).

export interface LiveAgent {
  /** "machineId/projectId/laneId": the agent's route key. */
  readonly id: string;
  readonly project: ProjectKey;
  /** Live-merged. */
  readonly row: AgentRow;
}

/** The fields an agent's row shows; a frame that changes none of them keeps the row's object. */
const sameAgent = (a: AgentRow, b: AgentRow): boolean =>
  a.projectTitle === b.projectTitle &&
  a.size === b.size &&
  a.model === b.model &&
  a.modelName === b.modelName &&
  a.effort === b.effort &&
  a.profile === b.profile &&
  a.status === b.status &&
  a.statusReason === b.statusReason &&
  a.waitingSince === b.waitingSince &&
  a.title === b.title &&
  a.startedAt === b.startedAt &&
  a.pr?.number === b.pr?.number &&
  JSON.stringify(a.live?.activity) === JSON.stringify(b.live?.activity);

const leadFirst = (a: AgentRow, b: AgentRow): number => Number(b.role === "lead") - Number(a.role === "lead");

let lastAgents: readonly LiveAgent[] | undefined;

/**
 * Every agent at work or waiting, across all projects; a lead only while it works or waits. Undefined until
 * agents_list first answered. By project, its lead first, then oldest first: an agent never moves as
 * others start, change or finish, so the row under the pointer stays put. A lane frame that changes no row's fields
 * hands back the same list.
 */
export const selectLiveAgents = memo(
  (s) => [s.agents, s.live.lanes, s.live.ended],
  (agents, liveLanes, ended): readonly LiveAgent[] | undefined => {
    if (agents === undefined) return (lastAgents = undefined);
    const before = new Map((lastAgents ?? []).map((a) => [a.id, a]));
    const out: LiveAgent[] = [];
    for (const r of agents) {
      const row = mergeLane(r, liveLanes[r.laneId], ended[r.laneId]);
      if (settled(row.status) || (row.role === "lead" && row.status === "idle")) continue;
      const project = projectKey(row.projectRef);
      const id = `${project}/${row.laneId}`;
      const prior = before.get(id);
      out.push(prior !== undefined && sameAgent(prior.row, row) ? prior : { id, project, row });
    }
    out.sort(
      (a, b) =>
        a.row.projectTitle.localeCompare(b.row.projectTitle) ||
        a.project.localeCompare(b.project) ||
        leadFirst(a.row, b.row) ||
        (a.row.startedAt ?? "\uffff").localeCompare(b.row.startedAt ?? "\uffff") ||
        a.row.laneId.localeCompare(b.row.laneId),
    );
    const unchanged = lastAgents?.length === out.length && out.every((a, i) => a === lastAgents?.[i]);
    if (!unchanged) lastAgents = out;
    return lastAgents;
  },
);

/** One agent by its route key; undefined while loading or once it finished. */
export const selectLiveAgent = perKey((id) =>
  memo(
    (s) => [selectLiveAgents(s)],
    (agents): LiveAgent | undefined => agents?.find((a) => a.id === id),
  ),
);

/** O(1) lookup maps for live agents by taskId and by machineId/threadId (AgentCard). */
export const selectLiveAgentMaps = memo(
  (s) => [selectLiveAgents(s)],
  (agents): { readonly byTask: ReadonlyMap<string, LiveAgent>; readonly byThread: ReadonlyMap<string, LiveAgent> } | undefined => {
    if (agents === undefined) return undefined;
    const byTask = new Map<string, LiveAgent>();
    const byThread = new Map<string, LiveAgent>();
    for (const a of agents) {
      if (a.row.taskId !== undefined) byTask.set(a.row.taskId, a);
      if (a.row.threadRef !== undefined) byThread.set(`${a.row.threadRef.machineId}/${a.row.threadRef.threadId}`, a);
    }
    return { byTask, byThread };
  },
);

/** O(1) lookup maps for all known agents by taskId/laneId and by machineId/threadId (RefChip, AgentCard). */
export const selectAgentMaps = memo(
  (s) => [s.agents],
  (agents): { readonly byId: ReadonlyMap<string, AgentRow>; readonly byThread: ReadonlyMap<string, AgentRow> } | undefined => {
    if (agents === undefined) return undefined;
    const byId = new Map<string, AgentRow>();
    const byThread = new Map<string, AgentRow>();
    for (const r of agents) {
      byId.set(r.laneId, r);
      if (r.taskId !== undefined) byId.set(r.taskId, r);
      if (r.threadRef !== undefined) byThread.set(`${r.threadRef.machineId}/${r.threadRef.threadId}`, r);
    }
    return { byId, byThread };
  },
);

/** O(1) lookup map from an agent's taskId or laneId to the open order card and lane holding it (RefChip). */
export const selectAgentOrderMap = memo(
  (s) => [s.orders],
  (orders): ReadonlyMap<string, { readonly title: string; readonly project: ProjectRef }> | undefined => {
    if (orders === undefined) return undefined;
    const map = new Map<string, { readonly title: string; readonly project: ProjectRef }>();
    for (const card of Object.values(orders)) {
      for (const lane of card.lanes) {
        const entry = { title: lane.title, project: card.projectRef };
        map.set(lane.laneId, entry);
        if (lane.taskId !== undefined) map.set(lane.taskId, entry);
      }
    }
    return map;
  },
);
