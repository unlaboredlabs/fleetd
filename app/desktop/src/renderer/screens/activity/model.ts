// The Activity feed's model: which hub events it shows and in what words, what its menu narrows it to, and the
// rows it lays them out as (days, the "since you last looked" divider, and runs of one thing folded into one row).
// Pure, so the grouping is tested without a screen.
import { changeLabel, hostOf, parsePrUrl, prLink, repoChangeRef } from "../../../shared/gitHost.ts";
import type { HubEvent, HubEventType } from "../../../shared/contracts";
import { dayLabel } from "../chat/model";
import { keyWords } from "../decisions/model";
import type { PanelView, PrKey } from "../shell/routes";

/** One agent's DM to others, with its recipients' outcomes as they stood when it went (W533). */
export const DM_EVENT = "agent.messaged" satisfies HubEventType;

/** Transient chat system activity recorded in the log for Activity (memory, setup, connections, stops, etc.). */
export const ACTIVITY_EVENT = "chat.activity" satisfies HubEventType;

export type ActivityKind = "agents" | "reviews" | "merges" | "asks" | "dms" | "other";

export const KINDS: readonly ActivityKind[] = ["agents", "reviews", "merges", "asks", "dms", "other"];

export const KIND_WORD: Readonly<Record<ActivityKind, string>> = {
  agents: "Agents",
  reviews: "Reviews",
  merges: "Merges",
  asks: "Asks you",
  dms: "DMs",
  other: "Other",
};

/** The event types each kind shows. Anything else (chat messages, presence, clone progress) is not activity. */
const TYPES: Readonly<Record<ActivityKind, readonly HubEventType[]>> = {
  agents: ["task.started", "task.completed", "task.failed", "task.cancelled"],
  reviews: ["review.verdict"],
  merges: ["change.queued", "change.needs_rebase", "change.ci_failed", "change.refused", "pr.merged", "pr.merged_outside"],
  asks: ["request.opened", "request.updated"],
  dms: [DM_EVENT],
  other: [ACTIVITY_EVENT, "workstream.created", "workstream.done", "project.fetch_failed", "decision.recorded"],
};

/**
 * What History opens on: what was asked, decided and merged, and what failed. An agent's start and end, a check that
 * failed and went back to its agent, and a DM are the work's own steps: Everything has them.
 */
const HIGHLIGHTS: readonly HubEventType[] = [
  "request.opened",
  "request.updated",
  "workstream.created",
  "workstream.done",
  "decision.recorded",
  "pr.merged",
  "pr.merged_outside",
  "change.refused",
  "task.failed",
  "project.fetch_failed",
];

/** The bot's own beginning: under Everything, where its History starts. */
const ADDED = "project.added" satisfies HubEventType;
/** The workspace's own events, of no one bot: only under Everything. */
const WORKSPACE: readonly HubEventType[] = ["agents.cap", "key.paired"];

/**
 * DMs is a log of its own (screens/dms): chosen, it shows from agent_messages. Under Everything, its events fold one
 * row per pair and hour.
 */
export const DMS: ActivityKind = "dms";

const KIND_OF: ReadonlyMap<string, ActivityKind> = new Map<string, ActivityKind>([...[ADDED, ...WORKSPACE].map((t) => [t, "other"] as const), ...KINDS.flatMap((k) => TYPES[k].map((t) => [t, k] as const))]);

export const kindOf = (type: HubEventType): ActivityKind | undefined => KIND_OF.get(type);

/** What History is showing: its opening view, everything, or one kind of event. */
export type Shown = "highlights" | "everything" | ActivityKind;

/** The types to read for `shown`, in a stable order (they are part of the read's key). */
export const typesFor = (shown: Shown): readonly HubEventType[] => {
  if (shown === "highlights") return HIGHLIGHTS;
  return shown === "everything" ? [...KINDS.flatMap((k) => TYPES[k]), ADDED, ...WORKSPACE] : TYPES[shown];
};

/** Whether the read takes the workspace's own events too. */
export const hubWideFor = (shown: Shown): boolean => shown === "everything";

const webPairing = (data: { web?: unknown; deviceName?: unknown } | undefined): boolean => data?.web === true || data?.deviceName === "Web browser";

/** Whether `e` is a legacy `chat.message` system event kept in history for Activity (excluding held rules waiting on an admin). */
export const isLegacySystemEvent = (e: HubEvent): boolean => {
  if (e.type !== "chat.message") return false;
  const data = record(e.data);
  if (data["author"] !== "system") return false;
  const msg = record(data["message"]);
  const rem = record(msg["remembered"] ?? data["remembered"]);
  return rem["hold"] !== "waiting";
};

/** Whether `e` belongs in the feed of `project` as `shown`: its own events, and the workspace's under Everything. */
export const inFeed = (e: HubEvent, project: { readonly machineId: string; readonly projectId: string }, shown: Shown): boolean => {
  if (isLegacySystemEvent(e) ? shown !== "everything" && shown !== "other" : !typesFor(shown).includes(e.type)) return false;
  // A browser signing in to the web app pairs a key each time: Your devices lists it, a bot's history doesn't.
  // Before the cloud marked them, its web sign-ins all paired as "Web browser" (fleetd-cloud's DEVICE_NAME then).
  if (e.type === "key.paired" && webPairing(e.data as { web?: unknown; deviceName?: unknown } | undefined)) return false;
  if (e.machineId === undefined && e.projectId === undefined) return hubWideFor(shown);
  return e.machineId === project.machineId && e.projectId === project.projectId;
};

/** `events` (newest first) from the bot's beginning on: what happened in the workspace before it was made isn't its history. */
export const sinceAdded = (events: readonly HubEvent[]): { readonly events: readonly HubEvent[]; readonly whole: boolean } => {
  const start = events.findIndex((e) => e.type === ADDED && record(e.data)["created"] === true);
  return start === -1 ? { events, whole: false } : { events: events.slice(0, start + 1), whole: true };
};

/** What the row's icon draws. */
export type Icon =
  | "started"
  | "finished"
  | "failed"
  | "cancelled"
  | "review"
  | "queued"
  | "merged"
  | "sentBack"
  | "refused"
  | "approval"
  | "secret"
  | "answered"
  | "denied"
  | "order"
  | "orderDone"
  | "decision"
  | "warning"
  | "device"
  | "cap"
  | "dm"
  | "noWake"
  | "memory"
  | "setup"
  | "connection"
  | "vault"
  | "activity";

/** The icon's colour, in the status chips' vocabulary: amber is "needs you", red only for failure. */
export type Tone = "needs-you" | "failed" | "done" | "quiet";

/** One event as the feed words it. */
export interface Line {
  readonly seq: number;
  readonly at: string;
  readonly kind: ActivityKind;
  readonly icon: Icon;
  readonly tone: Tone;
  /** What happened, short and in plain words: "Agent finished", "Merged #31". Never an internal id. */
  readonly text: string;
  /** Said a step stronger than a quiet line, without asking anything of the person (a refused wake). */
  readonly strong?: boolean | undefined;
  /** Quieter, after it: the task's title, the reason, the command. */
  readonly detail?: string | undefined;
  /** The internal ids it is about ("T12", "X4"), for the row's tooltip only. */
  readonly ids?: string | undefined;
  /** Where the row opens in the panel, when the event names an agent or a PR. */
  readonly link?: PanelView | undefined;
  /** Lines next to each other with the same `run.key` fold into one row worded by `run.label(count)`. */
  readonly run?: { readonly key: string; readonly label: (n: number) => string } | undefined;
  /** Undo action offered on memory and setup activity rows in Activity. */
  readonly undo?:
    | { readonly kind: "memory"; readonly id: string; readonly refreshed?: boolean }
    | { readonly kind: "setup"; readonly id: string; readonly setupKind?: string }
    | undefined;
  /** True when the row's own payload already marks it undone (legacy system rows). */
  readonly undone?: boolean | undefined;
  /** When this event itself records an undo of an earlier change, the id of the change it undid. */
  readonly undoes?: string | undefined;
}

const record = (v: unknown): Readonly<Record<string, unknown>> => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isInteger(v) && v > 0 ? v : undefined);

/** The hub's summary after its "T12 completed: " head, which the row already says. */
const tail = (summary: string): string | undefined => {
  const at = summary.indexOf(": ");
  return at === -1 ? undefined : str(summary.slice(at + 2).trim());
};

/** "https://github.com/acme/shop/pull/31" or "fleetd://github.com/acme/shop/pull/1000000012" as a change key. */
export const prOfUrl = (url: string | undefined): PrKey | undefined => {
  if (url === undefined) return undefined;
  const link = url.includes("://") ? url : `https://${url}`;
  return prLink(link.replace(/^(https:\/\/[^/]+\/(?:[^/]+\/){1,2}[^/]+)\/pulls\//u, "$1/pull/")) ?? parsePrUrl(link);
};

const prOf = (data: Readonly<Record<string, unknown>>): PrKey | undefined => {
  const number = num(data["prNumber"]);
  if (number !== undefined) return { repo: str(data["repo"]) ?? null, number };
  return prOfUrl(str(data["prUrl"]) ?? str(data["pr"]));
};

const prView = (pr: PrKey | undefined): PanelView | undefined => (pr === undefined ? undefined : { tab: "prs", pr });

const plural = (n: number, one: string, many: string = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** `e` in the feed's words, or undefined when the feed doesn't show its type. */
export function describe(e: HubEvent): Line | undefined {
  const legacySystem = isLegacySystemEvent(e);
  const kind = kindOf(e.type) ?? (legacySystem ? "other" : undefined);
  if (kind === undefined) return undefined;
  const data = record(e.data);
  const taskId = str(data["taskId"]);
  const workstream = str(data["workstreamId"]);
  const agent: PanelView | undefined = taskId === undefined ? undefined : { tab: "agents", agent: taskId };
  const ids = [taskId, str(data["changeId"]), workstream].filter((id) => id !== undefined).join(" · ") || undefined;
  const base = { seq: e.seq, at: e.at, kind, ids };
  if (legacySystem) return legacySystemLine(e, data, base);
  const pr = prOf(data);
  const prWord = pr === undefined ? "a change" : changeLabel(pr.number);
  switch (e.type) {
    case "task.started":
      return {
        ...base,
        icon: "started",
        tone: "quiet",
        text: "Agent started",
        detail: tail(e.summary),
        link: agent,
        ...(workstream === undefined ? {} : { run: { key: `started:${workstream}`, label: (n: number) => `${plural(n, "agent")} started` } }),
      };
    case "task.completed":
      return { ...base, icon: "finished", tone: "done", text: "Agent finished", detail: tail(e.summary), link: agent };
    case "task.failed":
      return {
        ...base,
        icon: "failed",
        tone: "failed",
        text: "Agent failed",
        detail: tail(e.summary),
        link: agent,
        ...(taskId === undefined ? {} : { run: { key: `failed:${taskId}`, label: (n: number) => `Agent failed ${plural(n, "time")}` } }),
      };
    case "task.cancelled":
      return { ...base, icon: "cancelled", tone: "quiet", text: "Agent stopped", detail: tail(e.summary), link: agent };
    case "review.verdict": {
      // This is one task's new findings, not the result of earlier fixes or the whole review.
      const blocking = num(data["blocking"]);
      const notes = num(data["nonBlocking"]);
      const detail = [str(data["model"]), blocking && plural(blocking, "new blocking finding"), notes && plural(notes, "new suggestion")].filter(Boolean).join(" · ");
      const subject = pr === undefined ? workstream : repoChangeRef(pr.repo ?? "", pr.number);
      return {
        ...base,
        icon: "review",
        tone: "quiet",
        text: pr === undefined ? "Reviewer reported" : `Reviewer reported on ${prWord}`,
        detail: detail || undefined,
        link: prView(pr) ?? agent,
        ...(subject === undefined ? {} : { run: { key: `review:${subject}`, label: (n: number) => `${plural(n, "review")} of ${pr === undefined ? "one PR" : prWord}` } }),
      };
    }
    case "change.queued":
      return { ...base, icon: "queued", tone: "quiet", text: `${prWord} queued to merge`, link: prView(pr) };
    case "change.needs_rebase":
    case "change.ci_failed": {
      const change = str(data["changeId"]);
      const checks = Array.isArray(data["checks"]) ? data["checks"].filter((c): c is string => typeof c === "string") : [];
      return {
        ...base,
        icon: "sentBack",
        tone: "needs-you",
        text: e.type === "change.ci_failed" ? "Sent back: CI failed" : "Sent back: needs updating with the latest changes",
        detail: checks.length > 0 ? checks.join(", ") : tail(e.summary),
        link: prView(pr),
        ...(change === undefined ? {} : { run: { key: `train:${change}`, label: (n: number) => `Sent back ${plural(n, "time")}` } }),
      };
    }
    case "change.refused":
      return { ...base, icon: "refused", tone: "failed", text: `${prWord} wasn’t merged`, detail: str(data["fix"]) ?? tail(e.summary), link: prView(pr) };
    case "pr.merged": {
      const into = str(data["base"]);
      const asked = str(record(data["askedBy"])["name"]);
      return { ...base, icon: "merged", tone: "done", text: `Merged ${prWord}${into === undefined ? "" : ` into ${into}`}`, ...(asked === undefined ? {} : { detail: `for ${asked}` }), link: prView(pr) };
    }
    case "pr.merged_outside":
      return { ...base, icon: "merged", tone: "quiet", text: `${prWord} was merged on ${hostOf(pr?.repo ?? "").name}`, detail: str(data["mergedBy"]), link: prView(pr) };
    case "request.opened":
    case "request.updated":
      return request(e, data, base);
    case "workstream.created":
      return { ...base, icon: "order", tone: "quiet", text: "New order", detail: tail(e.summary) };
    case "workstream.done":
      return { ...base, icon: "orderDone", tone: "done", text: "Order closed", detail: str(data["reason"]) ?? tail(e.summary) };
    case "project.fetch_failed":
      return { ...base, icon: "warning", tone: "failed", text: "Couldn’t fetch the remote", detail: tail(e.summary) ?? e.summary };
    case "decision.recorded":
      return { ...base, icon: "decision", tone: "quiet", text: "Decision recorded", detail: decision(e.summary) };
    case "project.added":
      return { ...base, icon: "order", tone: "quiet", text: "Bot added" };
    case "agents.cap":
      return { ...base, icon: "cap", tone: "quiet", text: "Max agents changed", detail: e.summary };
    case "key.paired":
      return { ...base, icon: "device", tone: "quiet", text: "A device paired", detail: str(data["deviceName"]) };
    case DM_EVENT:
      return dm(e, data, base);
    case ACTIVITY_EVENT:
      return chatActivity(e, data, base);
    default:
      return undefined;
  }
}

function activityIcon(kind: string | undefined): Icon {
  switch (kind) {
    case "memory":
    case "memory_refreshed":
      return "memory";
    case "setup":
    case "skill":
    case "repo":
      return "setup";
    case "connection":
      return "connection";
    case "vault":
    case "purchase":
      return "vault";
    case "stop":
    case "agent":
      return "cancelled";
    case "train":
      return "merged";
    case "approval":
      return "answered";
    case "lead":
    case "machine":
    case "billing":
    case "cap":
      return "warning";
    default:
      return "activity";
  }
}

function activityTone(tone: string | undefined): Tone {
  if (tone === "danger") return "failed";
  if (tone === "warning") return "needs-you";
  return "quiet";
}

function chatActivity(e: HubEvent, data: Readonly<Record<string, unknown>>, base: Pick<Line, "seq" | "at" | "kind" | "ids">): Line {
  const text = str(data["label"]) ?? e.summary;
  const detail = str(data["detail"]);
  const actKind = str(data["kind"]);
  const memoryId = str(data["memoryId"]);
  const setupId = str(data["setupId"]);
  const setupKind = str(data["setupKind"]);
  const undone = data["undone"] === true;
  const undo: Line["undo"] = undone
    ? undefined
    : memoryId !== undefined
      ? { kind: "memory", id: memoryId, ...(actKind === "memory_refreshed" ? { refreshed: true } : {}) }
      : setupId !== undefined
        ? { kind: "setup", id: setupId, ...(setupKind !== undefined ? { setupKind } : {}) }
        : undefined;
  const undoes = undone ? (memoryId ?? setupId) : undefined;
  return {
    ...base,
    icon: activityIcon(actKind),
    tone: activityTone(str(data["tone"])),
    text,
    ...(detail !== undefined ? { detail } : {}),
    ...(undo !== undefined ? { undo } : {}),
    ...(undoes !== undefined ? { undoes } : {}),
  };
}

function legacySystemLine(e: HubEvent, data: Readonly<Record<string, unknown>>, base: Pick<Line, "seq" | "at" | "kind" | "ids">): Line {
  const msg = record(data["message"]);
  const text = str(msg["text"]) ?? str(data["text"]) ?? e.summary;
  const messageId = str(msg["messageId"]) ?? str(data["messageId"]);
  const remRaw = msg["remembered"] ?? data["remembered"];
  const remembered = remRaw !== undefined ? record(remRaw) : undefined;
  if (remembered !== undefined) {
    const undone = remembered["undone"] === true;
    const dropped = remembered["hold"] === "dropped";
    return {
      ...base,
      icon: "memory",
      tone: "quiet",
      text,
      ...(undone ? { undone: true } : !dropped && messageId !== undefined ? { undo: { kind: "memory", id: messageId } } : {}),
    };
  }
  if ((msg["memoryRefreshed"] ?? data["memoryRefreshed"]) !== undefined) {
    return {
      ...base,
      icon: "memory",
      tone: "quiet",
      text,
      ...(messageId !== undefined ? { undo: { kind: "memory", id: messageId, refreshed: true } } : {}),
    };
  }
  const scRaw = msg["setupChanged"] ?? data["setupChanged"];
  if (scRaw !== undefined) {
    const sc = record(scRaw);
    const undone = sc["undone"] === true;
    const setupKind = str(sc["kind"]);
    return {
      ...base,
      icon: "setup",
      tone: "quiet",
      text,
      ...(undone ? { undone: true } : messageId !== undefined ? { undo: { kind: "setup", id: messageId, ...(setupKind !== undefined ? { setupKind } : {}) } } : {}),
    };
  }
  return { ...base, icon: "activity", tone: "quiet", text };
}

/**
 * One agent's DM to others: "T2573 → T2577" and its opening words, folded with the pair's other DMs of the same hour
 * ("3 DMs · T2573 ↔ T2577"). A wake the guard refused stands on its own line, in words: "T2584 didn’t wake T2567". A
 * note to the bot has no recipients: "T2573 → the bot", on a line of its own.
 */
function dm(e: HubEvent, data: Readonly<Record<string, unknown>>, base: Pick<Line, "seq" | "at" | "kind">): Line | undefined {
  const from = str(data["from"]);
  const to = (Array.isArray(data["to"]) ? data["to"] : []).map(record).filter((t) => str(t["taskId"]) !== undefined);
  const dms: PanelView = { tab: "activity", dms: true };
  if (from !== undefined && data["toBot"] === true) {
    const ids = [from, str(data["messageId"])].filter((x) => x !== undefined).join(" · ");
    return { ...base, ids, icon: "dm", tone: "quiet", text: `${from} → the bot`, detail: str(data["text"]), link: dms };
  }
  if (from === undefined || to.length === 0) return undefined;
  const ids = to.map((t) => str(t["taskId"]) as string);
  const words = str(data["text"]);
  const ref = { ...base, ids: [from, ...ids, str(data["messageId"])].filter((x) => x !== undefined).join(" · ") };
  const no = to.find((t) => t["outcome"] === "not_woken");
  if (no !== undefined) {
    return { ...ref, icon: "noWake", tone: "quiet", strong: true, text: `${from} didn’t wake ${str(no["taskId"]) ?? ""}`, detail: str(no["detail"]) ?? words, link: dms };
  }
  const woke = to.find((t) => t["outcome"] === "woke");
  const pair = [from, ...ids].sort().join(" ↔ ");
  const hour = e.at.slice(0, 13);
  return {
    ...ref,
    icon: "dm",
    tone: "quiet",
    text: `${from} → ${ids.join(", ")}`,
    detail: woke === undefined ? words : `started ${str(woke["taskId"]) ?? ""} again${words === undefined ? "" : ` · ${words}`}`,
    link: dms,
    run: { key: `dm:${pair}@${hour}`, label: (n: number) => `${plural(n, "DM")} · ${pair}` },
  };
}

/** "D4 merge.style = squash" as the Decisions tab words it: "Merge style = squash", without its id. */
const decision = (summary: string): string | undefined => {
  const said = summary.replace(/^D\d+\s+/u, "");
  const kv = /^(\S+)\s*=\s*(.*)$/su.exec(said);
  return str(kv === null ? said : `${keyWords(kv[1] ?? "")} = ${kv[2] ?? ""}`);
};

/**
 * A secret or an approval asked for or answered. The summary names the secret by its key and the approval by its
 * command, never a value: the hub writes it so.
 */
function request(e: HubEvent, data: Readonly<Record<string, unknown>>, base: Pick<Line, "seq" | "at" | "kind">): Line {
  const secret = data["kind"] === "secret";
  const state = str(data["state"]) ?? "open";
  const what = tail(e.summary);
  const detail = secret ? what?.replace(/^secret\s+/u, "") : what;
  const id = str(data["requestId"]);
  // Folded, a request is named by what it asks for; its row says where it got to.
  const named = secret ? `Secret ${detail ?? "request"}` : `Approval: ${detail ?? "a command"}`;
  const run = id === undefined ? undefined : { key: `request:${id}`, label: () => named };
  const words: Readonly<Record<string, readonly [string, Icon, Tone]>> = secret
    ? {
        open: ["Secret asked for", "secret", "needs-you"],
        stored: ["Secret stored", "answered", "done"],
        withdrawn: ["Secret request withdrawn", "cancelled", "quiet"],
      }
    : {
        open: [e.type === "request.opened" ? "Approval asked" : "Approval asked again", "approval", "needs-you"],
        approved: ["Approved", "answered", "done"],
        denied: ["Denied", "denied", "quiet"],
        ran: ["Approved command ran", "answered", "done"],
        failed: ["Approved command failed", "failed", "failed"],
      };
  const [text, icon, tone] = words[state] ?? [secret ? "Secret request updated" : "Approval updated", secret ? "secret" : "approval", "quiet"];
  return { ...base, icon, tone, text, detail, run };
}

/** The lines of `events`, newest first, without repeats and without what the feed doesn't show. */
export const linesOf = (events: Iterable<HubEvent>): Line[] => {
  const bySeq = new Map<number, Line>();
  for (const e of events) {
    if (bySeq.has(e.seq)) continue;
    const line = describe(e);
    if (line !== undefined) bySeq.set(e.seq, line);
  }
  return [...bySeq.values()].sort((a, b) => b.seq - a.seq);
};

/** A row of the feed. */
export type Row =
  | { readonly t: "day"; readonly key: string; readonly label: string }
  | { readonly t: "since"; readonly key: string }
  | { readonly t: "line"; readonly key: string; readonly line: Line; readonly child?: boolean }
  | { readonly t: "run"; readonly key: string; readonly label: string; readonly lines: readonly Line[]; readonly open: boolean };

/** One line, or a run of lines with one `run.key` side by side. */
export type Group = { readonly line: Line } | { readonly key: string; readonly label: string; readonly lines: readonly Line[] };

/**
 * Folds runs: lines next to each other (newest first) with the same run key become one group of two or more. A run
 * never spans a day or the "since you last looked" mark, so a folded row is always one day's and one side's.
 */
export function groups(lines: readonly Line[], nowMs: number, seenSeq?: number, timeZone?: string): Group[] {
  const out: Group[] = [];
  let i = 0;
  while (i < lines.length) {
    const first = lines[i];
    if (first === undefined) break;
    let j = i + 1;
    const run = first.run;
    if (run !== undefined) {
      const day = dayLabel(first.at, nowMs, timeZone);
      const side = seenSeq === undefined || first.seq > seenSeq;
      for (;;) {
        const next = lines[j];
        if (next?.run?.key !== run.key || dayLabel(next.at, nowMs, timeZone) !== day) break;
        if (seenSeq !== undefined && next.seq > seenSeq !== side) break;
        j++;
      }
    }
    const members = lines.slice(i, j);
    const oldest = members[members.length - 1];
    if (members.length > 1 && run !== undefined && oldest !== undefined) {
      // Keyed by its oldest line: a newer event joining the run keeps it open.
      out.push({ key: `${run.key}@${oldest.seq}`, label: run.label(members.length), lines: members });
    } else out.push({ line: first });
    i = j;
  }
  return out;
}

const newestOf = (g: Group): Line => ("line" in g ? g.line : (g.lines[0] as Line));

/**
 * The feed's rows: a day's name over its lines, the "since you last looked" divider above the first line the person
 * has seen (only when something newer is above it), and each run as one row, its lines under it when `open` has it.
 */
export function layout(
  lines: readonly Line[],
  opts: { readonly nowMs: number; readonly seenSeq?: number | undefined; readonly open?: ReadonlySet<string>; readonly timeZone?: string },
): Row[] {
  const { nowMs, seenSeq, timeZone } = opts;
  const rows: Row[] = [];
  let day: string | undefined;
  let newer = false;
  let marked = false;
  for (const g of groups(lines, nowMs, seenSeq, timeZone)) {
    const top = newestOf(g);
    if (seenSeq !== undefined && !marked) {
      if (top.seq > seenSeq) newer = true;
      else {
        marked = true;
        if (newer) rows.push({ t: "since", key: "since" });
      }
    }
    const label = dayLabel(top.at, nowMs, timeZone);
    if (label !== day) {
      day = label;
      rows.push({ t: "day", key: `day:${label}`, label });
    }
    if ("line" in g) {
      rows.push({ t: "line", key: `e${top.seq}`, line: top });
      continue;
    }
    const open = opts.open?.has(g.key) ?? false;
    rows.push({ t: "run", key: g.key, label: g.label, lines: g.lines, open });
    if (open) for (const line of g.lines) rows.push({ t: "line", key: `e${line.seq}`, line, child: true });
  }
  return rows;
}
