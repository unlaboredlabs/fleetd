// What a project's screens show and offer, from the hub's answers: pure, so the tests pin them. The hub checks every
// call; these say in the desktop's words what a delete does.
import { connectionModel, deleteWords as eraseWords, isMerged, ranName, reviewModel, RUNNER_ID, runModel, settingsPath, tilde, twinLines, type AgentRow, type OffReason, type OrderCard, type PrRow, type ProjectSettings, type ProjectSummary, type TodoItem } from "../../desktop";
import type { Machine } from "../../store";
import { agentStatus, failedReason, hasEnded, recentlyEnded } from "../agent/model";

/** A machine by its name; on a fleetd cloud team, its hosted runner is fleetd's computers, not a machine of the team's. */
export const machineName = (machines: readonly Machine[], machineId: string, cloud = false): string =>
  cloud && machineId === RUNNER_ID ? "fleetd's computers" : (machines.find((m) => m.machineId === machineId)?.name ?? machineId);

/** Under why a screen kind can't open: a member's who to ask, or where an admin fixes it. An update is pressed on
 * Machines' Updates, as the desktop's Settings has it. */
export const offFooter = (off: OffReason, admin: boolean, ask: string | null, cloud: boolean): { footer?: string } => {
  if (!admin) return ask === null ? {} : { footer: ask };
  if (off.fix === "none") return {};
  return { footer: `Fix it in the desktop app, under ${settingsPath(cloud, "Machines", ...(off.fix === "update" ? ["Updates"] : []))}.` };
};

/** A bot in Settings › Bots. `twin` tells it from another of its name. */
export interface BotEntry {
  readonly key: string;
  readonly project: ProjectSummary;
  readonly twin?: string | undefined;
}

/** Settings › Bots: those with a Simple switch, by name. */
export const settingsBots = (projects: Readonly<Record<string, ProjectSummary>>, nowMs: number): BotEntry[] => {
  const listed = Object.entries(projects).filter(([, p]) => p.simpleMode !== undefined);
  const twins = twinLines(listed.map(([, p]) => p), nowMs);
  return listed.map(([key, project]) => ({ key, project, twin: twins.get(key) })).sort((a, b) => a.project.title.localeCompare(b.project.title));
};

/** What an agent or task ran on, as the hub says it: its model's short name (`modelName`, from hubs with Leads and
 * Agents picks), else its raw id (`model`, older hubs), and the speed it ran at, Fast or Ultrafast. */
export interface RanOn {
  readonly model?: string | undefined;
  readonly modelName?: string | undefined;
  readonly fast?: boolean | undefined;
  readonly ultrafast?: boolean | undefined;
}

/** A word of a model id as a person reads it, capitalized. */
const idWord = (w: string): string => w.charAt(0).toUpperCase() + w.slice(1);

/**
 * The model's short name, as agent rows show it ("Opus 5.5", "GPT-6.2 Sol", "Gemini 4 Neon"), never a profile's name:
 * the hub's own `modelName`, else made from the id an older hub sends. "Fast" or "Ultrafast" follows a model run at it.
 */
export const modelWords = (r: RanOn): string => {
  const speed = r.ultrafast === true ? "Ultrafast" : r.fast === true ? "Fast" : undefined;
  const fast = (name: string) => (speed === undefined || name.endsWith(` ${speed}`) ? name : `${name.replace(/ Fast$/u, "")} ${speed}`);
  // An endpoint's model is what the endpoint calls it: its name says nothing about whose it is.
  if (connectionModel(r.model ?? "") !== undefined) return fast(ranName(r.modelName, r.model));
  if (r.modelName !== undefined && r.modelName !== "") return fast(r.modelName);
  if (r.model === undefined || r.model === "") return "";
  const id = r.model.replace(/^(antigravity|openai)\//u, "");
  // gpt-6.2-sol: GPT-6.2 Sol.
  const gpt = /^gpt-([^-]+)(.*)$/u.exec(id);
  if (gpt !== null) return fast([`GPT-${gpt[1] ?? ""}`, ...(gpt[2] ?? "").split("-").filter((w) => w !== "").map(idWord)].join(" "));
  if (id.startsWith("claude-")) {
    // claude-opus-5-5, or a dated claude-opus-4-8-20260101: its family, then its version's numbers joined by dots.
    const words = id.slice("claude-".length).split("-").filter((w) => !/^\d{8}$/u.test(w));
    const version = words.filter((w) => /^\d+$/u.test(w)).join(".");
    return fast([...words.filter((w) => !/^\d+$/u.test(w)).map(idWord), ...(version === "" ? [] : [version])].join(" "));
  }
  return fast(id.split("-").map(idWord).join(" "));
};

/** Its model and level as every screen words them (runModel); a review without a recorded run says so (reviewModel). */
export const agentModel = (run: RanOn & { role?: AgentRow["role"]; effort?: string | undefined; threadRef?: unknown }, reviewer = run.role === "reviewer" || run.role === "qa"): string => {
  const name = modelWords(run);
  return (reviewer ? reviewModel({ ...run, modelName: name }) : runModel(run, name)).replace(" · ", " ");
};

/** An ended agent's line under its title: what it ran on, then when it ended. */
export const endedDetail = (model: string, at: string | undefined): string | undefined =>
  at === undefined ? (model === "" ? undefined : model) : model === "" ? `Ended ${at}` : `${model}, ended ${at}`;

export type Tone = "accent" | "warning" | "danger" | "quiet";

export interface AgentLine {
  readonly id: string;
  /** Its task, which its page opens by once it ended. */
  readonly taskId?: string | undefined;
  readonly title: string;
  /** The model it runs on, by its short name ("Opus 5.5"); "" when the hub doesn't say. */
  readonly model: string;
  readonly status: string;
  readonly state: AgentRow["status"];
  readonly endedAt?: string | undefined;
  /** The bot's own lead, which the page's count of agents at work leaves out. */
  readonly lead: boolean;
  readonly startedAt?: string | undefined;
  /** Why it failed, in plain words, when it did and the hub says. */
  readonly reason?: string | undefined;
}

const agentLine = (row: AgentRow, nowMs: number): AgentLine => ({
  id: row.laneId,
  taskId: row.taskId,
  title: row.role === "lead" ? "Lead" : row.title.replace(/^review #/u, "Review #"),
  model: agentModel(row),
  state: row.status,
  status: agentStatus(row, nowMs),
  endedAt: row.endedAt,
  lead: row.role === "lead",
  startedAt: row.startedAt,
  reason: failedReason(row),
});

/** What runs now, the lead first, then the rest as the hub lists them; ended ones are left out (recentlyEnded lists them). */
export const agentLines = (agents: readonly AgentRow[], nowMs: number): AgentLine[] =>
  agents
    .filter((a) => !hasEnded(a))
    .sort((a, b) => Number(b.role === "lead") - Number(a.role === "lead"))
    .map((row) => agentLine(row, nowMs));

export const agentGroups = (agents: readonly AgentRow[], nowMs: number) => {
  const attention: AgentLine[] = [];
  const active: AgentLine[] = [];
  const idle: AgentLine[] = [];
  for (const agent of agentLines(agents, nowMs)) {
    if (agent.state === "idle") idle.push(agent);
    else if (agent.state === "waiting" || agent.state === "stalled" || agent.state === "parked") attention.push(agent);
    else active.push(agent);
  }
  return { attention, active, idle, finished: recentlyEnded(agents, nowMs).map((row) => agentLine(row, nowMs)) };
};

const PHASE: Record<OrderCard["phase"], string> = {
  waiting_on_you: "Needs you",
  working: "Working",
  reviewing: "In review",
  merging: "Merging",
  queued: "Queued",
  planning: "Planning",
  idle: "Idle",
  done: "Done",
  stopped: "Stopped",
};

export interface OrderLine {
  readonly id: string;
  readonly title: string;
  readonly phase: string;
  /** "2 of 3 steps": the board's settled of total, once it has more than one. */
  readonly progress?: string;
  readonly tone: Tone;
}

/** Its open orders, what needs you first, then the newest. */
export const orderLines = (orders: readonly OrderCard[]): OrderLine[] =>
  orders
    .filter((o) => o.state === "open")
    .sort((a, b) => Number(b.phase === "waiting_on_you") - Number(a.phase === "waiting_on_you") || b.updatedAt.localeCompare(a.updatedAt))
    .map((o) => ({
      id: o.workstreamId,
      title: o.title,
      phase: o.phaseDetail ?? PHASE[o.phase],
      ...(o.total > 1 ? { progress: `${String(o.settled)} of ${String(o.total)}` } : {}),
      tone: o.phase === "waiting_on_you" ? "warning" : o.phase === "idle" || o.phase === "queued" ? "quiet" : "accent",
    }));

/** How many recent merges its screen lists. */
const MERGES_SHOWN = 5;

/** Merged in the last this many days: what pr_list is asked for. */
export const MERGES_DAYS = 14;

export const openChanges = (prs: readonly PrRow[]) =>
  prs.filter((pr) => pr.state === "open").map(({ repo, number, title }) => ({ repo, number, title }));

/** Its newest merges, newest first. */
export const merges = (prs: readonly PrRow[]): PrRow[] =>
  prs
    .filter(isMerged)
    .sort((a, b) => (b.mergedAt ?? b.updatedAt).localeCompare(a.mergedAt ?? a.updatedAt))
    .slice(0, MERGES_SHOWN);

/** How many checklist items its screen lists; the rest are counted. */
const CHECKLIST_SHOWN = 8;

export interface Checklist {
  /** What's being done first, then what's to do, then what's done. */
  readonly items: readonly TodoItem[];
  /** Progress or a partial-history notice, undefined for an empty one. */
  readonly summary?: string;
  /** Left out past CHECKLIST_SHOWN. */
  readonly more: number;
}

const ORDER: Record<TodoItem["state"], number> = { doing: 0, todo: 1, done: 2 };

export const checklist = (items: readonly TodoItem[], truncated = false): Checklist => {
  const sorted = [...items].sort((a, b) => ORDER[a.state] - ORDER[b.state] || a.id - b.id);
  const done = items.filter((i) => i.state === "done").length;
  const summary = truncated ? `${String(items.length - done)} open. Some completed items aren’t shown` : `${String(done)} of ${String(items.length)} done`;
  return {
    items: sorted.slice(0, CHECKLIST_SHOWN),
    ...(items.length === 0 ? {} : { summary }),
    more: Math.max(0, sorted.length - CHECKLIST_SHOWN),
  };
};

export interface DeleteWords {
  readonly title: string;
  readonly message: string;
  readonly button: string;
  /** Its worktrees with uncommitted changes, which the delete loses: each named. */
  readonly unsaved: readonly string[];
  /**
   * The tickbox that deletes its folder too, off by default, and its note: the desktop's label, its folder on a line of
   * its own under it, as a phone's row is too narrow for both. None on fleetd's computers, where it always goes.
   */
  readonly folder?: { readonly label: string; readonly path: string; readonly note: string };
}

/**
 * The delete's confirm, the same for every project and in the desktop's own words (`deleteWords`): everything fleetd
 * keeps for it is erased, its folder too when ticked. Uncommitted changes it would lose are named apart (`unsaved`); the
 * confirm always asks for its name. `everyone`: who loses it, in a workspace of more than one person.
 */
export const deleteWords = (p: ProjectSummary, settings: ProjectSettings, everyone?: string): DeleteWords => {
  const unsaved = (settings.worktrees?.worktrees ?? []).filter((w) => w.uncommitted).map((w) => w.branch ?? tilde(w.path));
  const path = tilde(settings.workspaceRoot);
  const { message, folder } = eraseWords(p.title, p.machineId === RUNNER_ID, path, everyone);
  const label = folder?.label.endsWith(`, ${path}`) ? folder.label.slice(0, -(path.length + 2)) : folder?.label;
  return { title: `Delete ${p.title}?`, message, button: "Delete Bot", unsaved, ...(folder === undefined || label === undefined ? {} : { folder: { label, path, note: folder.note } }) };
};

/** A delete is confirmed by typing its name, as on the desktop: exactly, around spaces. */
export const deleteConfirmed = (typed: string, title: string): boolean => typed.trim() === title.trim() && title.trim() !== "";

/** Why a delete can't be asked now: its machine has to list its worktrees first, so no uncommitted work goes unseen. */
export const deleteBlocked = (settings: ProjectSettings): string | undefined =>
  settings.worktrees === undefined ? `Its working copies can't be checked for unsaved work now: ${settings.worktreesUnknown ?? "its machine hasn't listed them."} Delete it once they can be.` : undefined;

/** New Bot's line while the hub link is down: Create stays pressable and says this rather than going grey. */
export const NOT_CONNECTED = "Not connected to the workspace. Create works once it's back.";

/**
 * A bot just made with New Bot's Let fleetd merge switch on, the workspace refusing to set it: it stays You, and the
 * alert says so, why, and where to change it (its screen's Who merges).
 */
export const mergesRefused = (title: string, e: { readonly message: string; readonly fix?: string | undefined }): { title: string; message: string } => ({
  title: `You Still Merge ${title}'s PRs`,
  message: `${(e.fix === undefined || e.fix.trim() === "" ? e.message : `${e.message} ${e.fix}`).replace(/`/gu, "")} Change it on the bot's screen, under Who merges.`,
});

/** What New Bot still says once the link is `live` again: not that it is down. */
export const refusalNow = (refused: string | undefined, live: boolean): string | undefined => (live && refused === NOT_CONNECTED ? undefined : refused);

/**
 * Why New Bot's Create can't go now, first reason first; undefined when it can. `typed` is the add field's text as
 * typedRepo reads it, `typedBot` the bot a typed folder already is, `block` why its machine can't take it, `named` the
 * name it would get.
 */
export const createRefusal = (o: {
  live: boolean;
  typed: { readonly why: string } | { readonly repo: unknown } | null;
  typedBot: { readonly title: string; readonly workspaceRoot: string } | undefined;
  /** Why one of its repos can't be added from its host (refusedRepo). */
  mirrored?: string | undefined;
  block: string | undefined;
  named: string;
}): string | undefined => {
  if (!o.live) return NOT_CONNECTED;
  if (o.typed !== null && "why" in o.typed) return o.typed.why;
  if (o.typedBot !== undefined) return `${tilde(o.typedBot.workspaceRoot)} is already the bot ${o.typedBot.title}: open it from Chats.`;
  return o.mirrored ?? o.block ?? (o.named === "" ? "Name it, or add a repo." : undefined);
};

/**
 * The machines a new bot may go to that are online now: as the app's machines say (their events keep them), over what
 * the workspace's list said when read, at open or as the link came back, maybe a moment before a machine linked again.
 */
export const onlineNow = <W extends { readonly machineId: string; readonly online: boolean }>(workers: readonly W[], machines: readonly Machine[]): W[] =>
  workers
    .map((w) => {
      const m = machines.find((x) => x.machineId === w.machineId);
      return m === undefined ? w : { ...w, online: m.status !== "offline" };
    })
    .filter((w) => w.online);


/** How long an agent has run, as a clock's short words: "4m", "2h 5m", "3d"; under a minute "now". */
export const runningFor = (startedAt: string | undefined, nowMs: number): string | undefined => {
  if (startedAt === undefined) return undefined;
  const ms = nowMs - Date.parse(startedAt);
  if (!Number.isFinite(ms)) return undefined;
  const m = Math.floor(Math.max(0, ms) / 60_000);
  if (m < 1) return "now";
  if (m < 60) return `${String(m)}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 === 0 ? `${String(h)}h` : `${String(h)}h ${String(m % 60)}m`;
  return `${String(Math.floor(h / 24))}d`;
};

const DAY_MS = 86_400_000;

/** Merges a day over the last `days` days, the oldest first and today last, by the phone's own days. */
export const mergesByDay = (prs: readonly PrRow[], nowMs: number, days = MERGES_DAYS): number[] => {
  // Days count midnight to midnight on the phone's clock, so a day of 23 or 25 hours (a clock change) is still one day.
  const midnight = (ms: number) => new Date(ms).setHours(0, 0, 0, 0);
  const today = midnight(nowMs);
  const out: number[] = [];
  for (let i = 0; i < days; i++) out.push(0);
  for (const pr of prs) {
    if (!isMerged(pr)) continue;
    const at = Date.parse(pr.mergedAt ?? pr.updatedAt);
    if (!Number.isFinite(at)) continue;
    const ago = Math.round((today - midnight(at)) / DAY_MS);
    if (ago < 0 || ago >= days) continue;
    out[days - 1 - ago] = (out[days - 1 - ago] ?? 0) + 1;
  }
  return out;
};

/** How busy the bot is: agents at work (not the lead), merges in the last 7 days (today and the 6 before), orders open. */
export interface Glance {
  readonly working: number;
  readonly merged: number;
  readonly orders: number;
}

export const glanceOf = (agents: readonly AgentLine[], prs: readonly PrRow[], orders: readonly OrderCard[], nowMs: number): Glance => ({
  working: agents.filter((a) => !a.lead && (a.state === "working" || a.state === "starting")).length,
  merged: mergesByDay(prs, nowMs, 7).reduce((a, b) => a + b, 0),
  orders: orders.filter((o) => o.state === "open").length,
});

/** The numbers over a bot's page, only those with something to count: a bot that makes no changes shows none. */
export const figuresOf = (g: Pick<Glance, "merged" | "orders">): ReadonlyArray<{ readonly key: string; readonly value: number; readonly label: string }> => [
  ...(g.merged > 0 ? [{ key: "merged", value: g.merged, label: "Merged this week" }] : []),
  ...(g.orders > 0 ? [{ key: "orders", value: g.orders, label: g.orders === 1 ? "Order open" : "Orders open" }] : []),
];

/** Whether a bot's page has an Agents section: only with a row to put in it (its working agents are under Now). */
export const agentsListed = (a: { readonly idle: number; readonly finished: number; readonly messages: number; readonly agents: number | undefined; readonly reading: boolean }): boolean =>
  a.idle > 0 || a.finished > 0 || a.messages > 0 || a.agents === 0 || (a.agents === undefined && a.reading);
