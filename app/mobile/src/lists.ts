// The home list, as plain view data: every chat, newest first as on the desktop, each with its line
// (shared/rowLine.ts: what waits on you, "Working…", its lead's status line or its newest message). A project wants you
// as the desktop's sidebar says (screens/shell/model.ts): a secret or an approval open for it, or its lead waiting for
// your reply. An archived project is in neither, unless a card of its waits: it is under Archived. Pure, so it is
// unit-tested.
import { previewOf } from "./chatView";
import { sealKey } from "./claude";
import { botStage, cardOpen, chatItems, emptyChat, googleAsk, hasHidden, blockedStatus, isArchived, isChatVisible, leadLaneId, leadStart, notSent, QUESTIONS_DISMISS, questionsWait, requestWhat, rowSay, shellWord, stoppedOf, tilde, type BotStage, type Chat, type ChatItem, type ChatMessage, type CommandApprovalItem, type GoogleAsk, type HubError, type HumanRequest, type LeadStart, type ModelStop, type PersonRef, type ProjectChatState, type ProjectSummary, type Proposal, type RowLine, type Waiting } from "./desktop";
import { unreadCount, type Prefs } from "./prefs";
import { keyOf, newerCopy, sameJson, sayable, type Key, type State } from "./store";

let lastStarts: Readonly<Record<string, LeadStart>> = {};
/** Where each lead's start stands, by lane: the same object until one changes, as the lanes say more many times a second. */
const startsOf = (live: State["leadActivity"]): typeof lastStarts => {
  const next = Object.fromEntries(
    Object.entries(live).flatMap(([lane, activity]) => {
      const start = leadStart(true, activity);
      return start === undefined ? [] : [[lane, start] as const];
    }),
  );
  return sameJson(next, lastStarts) ? lastStarts : (lastStarts = next);
};

export const chatsState = (state: State, searching: boolean) => ({
  admin: state.admin,
  meRole: state.meRole,
  leftOut: state.leftOut,
  hub: state.hub,
  hubUpdate: state.hubUpdate,
  restart: state.restart,
  projects: state.projects,
  chatStates: state.chatStates,
  billingHeld: state.billingHeld,
  starts: startsOf(state.leadActivity),
  machines: state.machines,
  requests: state.requests,
  chats: state.chats,
  sends: state.sends,
  latest: state.latest,
  corpus: searching ? state.corpus : undefined,
  running: state.running,
  me: state.me,
  meName: state.meName,
  meAvatar: state.meAvatar,
});

export interface Row {
  readonly key: Key;
  readonly project: ProjectSummary;
  /** Archived, and shown only while a card of its waits, or under Archived. */
  readonly archived: boolean;
  /** Why it wants you, in a few words; undefined when it doesn't. */
  readonly want: string | undefined;
  /** What waits on you, for the row's line (shared/rowLine.ts); undefined when nothing does. */
  readonly waiting: Waiting | undefined;
  /** The lead's own line on where things stand (the chat state's `status`), while no one wrote since. */
  readonly status: string | undefined;
  readonly working: boolean;
  /** Where its lead's start stands, as its chat says it, while that is on screen. */
  readonly start?: LeadStart | undefined;
  /** Why it is stopped until a person acts on its model's account, for everyone who sees it. */
  readonly stopped?: string | undefined;
  /** A message of yours in it didn't go. */
  readonly notSent?: boolean | undefined;
  /** The open approvals it asks: the row's badge. */
  readonly approvals: number;
  /** Its newest message in one line, from its chat once read, else from its newest messages: "" when none of those is
   * one to show (fleetd's own lines), undefined till they're read. */
  readonly preview: string | undefined;
  /** Its agents at work, its lead not counted. */
  readonly running: number;
  /** Its chat has nothing in it yet, as far as read. */
  readonly empty: boolean;
  /** When it last spoke, or last did anything. */
  readonly at: string;
}

export interface Lists {
  readonly needsYou: readonly Row[];
  readonly chats: readonly Row[];
  /** Archived, with nothing waiting for you: the Archived filter's. */
  readonly archived: readonly Row[];
}

const plural = (n: number, one: string, many: string): string => `${String(n)} ${n === 1 ? one : many}`;

/**
 * Whether a request waits on you (`me`, hub_info's): it says no one in particular (`for`), or you, or who you are isn't
 * known yet. A teammate's shows in the chat, but marks only their phone.
 */
export const mine = (r: HumanRequest, me: string | undefined): boolean => r.for === undefined || me === undefined || r.for.personId === me;

/** Whom an open request waits on, by name, when that is someone else: this person may answer it too, and sees whose it is. */
export const waitsOnOther = (s: Pick<State, "requests" | "me">, requestId: string): string | undefined => {
  const r = s.requests?.find((x) => x.requestId === requestId);
  return r === undefined || s.me === undefined || mine(r, s.me) ? undefined : r.for?.name;
};

/** Whether a chat's lead waits on you: it needs someone, and you are among those it is for (`needsYouFor`), or no one in particular. */
export const waitsOnMe = (chat: ProjectChatState | undefined, me: string | undefined): boolean =>
  chat?.needsYou === true && (chat.needsYouFor === undefined || me === undefined || chat.needsYouFor.includes(me));

/** Where a stop ends when it isn't on this app's Connect a model, which takes only the workspace's keys: a person's own sign-in. */
export const endsElsewhere = (stop: ModelStop): string | undefined => (stop.person === undefined ? undefined : "Sign in again in fleetd on a computer.");

/**
 * Whether a chat waits on you, the one answer for all that says so: its row's place, line and dot, the Needs You filter
 * and its count, the chat's header, the bot and its page. A request open for you counts from the moment it is known,
 * before the chat's own state says so.
 */
export const needsMe = (s: Pick<State, "chatStates"> & Partial<Pick<State, "requests" | "me">>, key: Key): boolean =>
  waitsOnMe(s.chatStates[key], s.me) || (s.requests?.some((r) => r.state === "open" && keyOf(r.projectRef) === key && mine(r, s.me)) ?? false);

/** The same for a row, whose `want` was made by that rule. */
export const rowNeedsMe = (r: Pick<Row, "want">): boolean => r.want !== undefined;

/** A row's one dot, by the desktop's rule: amber while it needs you, over the quiet one for what you haven't read. */
export const rowDot = (r: Pick<ChatRow, "want" | "unread" | "markedUnread" | "muted">): "needsYou" | "unread" | "muted" | undefined =>
  rowNeedsMe(r) ? "needsYou" : r.unread > 0 || r.markedUnread ? (r.muted ? "muted" : "unread") : undefined;

interface OpenBucket {
  readonly approvals: HumanRequest[];
  readonly signIns: HumanRequest[];
  readonly secrets: HumanRequest[];
}

/** Single-pass O(R) index of open requests addressed to `me`, grouped by project key (replaces 5xP linear scans). */
const indexOpenRequests = (requests: readonly HumanRequest[] | undefined, me: string | undefined): Map<Key, OpenBucket> => {
  const map = new Map<Key, OpenBucket>();
  if (requests === undefined || requests.length === 0) return map;
  for (let i = 0; i < requests.length; i++) {
    const r = requests[i]!;
    if (r.state !== "open" || !mine(r, me)) continue;
    const key = keyOf(r.projectRef);
    let bucket = map.get(key);
    if (bucket === undefined) {
      bucket = { approvals: [], signIns: [], secrets: [] };
      map.set(key, bucket);
    }
    if (r.kind === "approval") bucket.approvals.push(r);
    if (r.secureInput?.signIn !== undefined) bucket.signIns.push(r);
    else if (r.kind === "secret") bucket.secrets.push(r);
  }
  return map;
};

/** Whether some secret has no field on the phone: neither the workspace nor its machine gives a key to seal it with. */
const onDesktop = (secrets: readonly HumanRequest[], machines: State["machines"] = []): boolean => secrets.some((r) => r.secret === undefined || sealKey(r.secret, machines) === undefined);

const wantFromBucket = (bucket: OpenBucket | undefined, needsYou: boolean, stopped: string | undefined, machines: State["machines"] | undefined): string | undefined => {
  if (needsYou && stopped !== undefined) return `Stopped: ${stopped}`;
  const approvals = bucket?.approvals.length ?? 0;
  if (approvals > 0) return `${plural(approvals, "approval", "approvals")} waiting`;
  const signIns = bucket?.signIns.length ?? 0;
  if (signIns > 0) return `${plural(signIns, "sign-in", "sign-ins")} to fill in`;
  const secrets = bucket?.secrets ?? [];
  if (secrets.length > 0) return `${plural(secrets.length, "secret", "secrets")} to enter${onDesktop(secrets, machines) ? " on the desktop" : ""}`;
  return needsYou ? "Waiting for your reply" : undefined;
};

/** Each Waiting made once per what it says, so a row that says the same is the same (sameChatRow); a few hundred at
 * most, the oldest let go first. */
const waitings = new Map<string, Waiting>();
const WAITINGS_MAX = 200;
const waitingAs = (w: Waiting): Waiting => {
  const k = `${w.kind}|${String(w.count)}|${w.elsewhere === true ? "d" : ""}|${w.what ?? ""}`;
  const known = waitings.get(k);
  if (known !== undefined) return known;
  if (waitings.size >= WAITINGS_MAX) waitings.delete(waitings.keys().next().value as string);
  waitings.set(k, w);
  return w;
};

/** What waits on you in a chat, as its row's line says it: the same order as wantFromBucket. */
const waitingFromBucket = (bucket: OpenBucket | undefined, needsYou: boolean, stopped: string | undefined, machines: State["machines"] | undefined): Waiting | undefined => {
  const first = (rs: readonly HumanRequest[], kind: Waiting["kind"], elsewhere = false): Waiting =>
    waitingAs({ kind, count: rs.length, what: rs[0] === undefined ? undefined : requestWhat(rs[0]), ...(elsewhere ? { elsewhere } : {}) });
  if (needsYou && stopped !== undefined) return waitingAs({ kind: "stopped", count: 1, what: stopped });
  if (bucket !== undefined) {
    if (bucket.approvals.length > 0) return first(bucket.approvals, "approve");
    if (bucket.signIns.length > 0) return first(bucket.signIns, "signIn");
    if (bucket.secrets.length > 0) return first(bucket.secrets, "secret", onDesktop(bucket.secrets, machines));
  }
  return needsYou ? waitingAs({ kind: "reply", count: 1 }) : undefined;
};

/**
 * What the list knows of a chat: the chat opened here, with its newest few messages in it where it lacks them or those
 * are newer (a chat held from an earlier link, which keeps what came since aside, or a card too big for its event, new
 * or answered since), or only those newest few.
 */
const knownChat = (s: Partial<Pick<State, "chats" | "latest">>, key: Key): Chat | undefined => {
  const chat = s.chats?.[key];
  const latest = s.latest?.[key];
  if (latest === undefined) return chat;
  if (chat === undefined) return { ...emptyChat, messages: [...latest] };
  const messages = [...chat.messages];
  let changed = false;
  for (const m of latest) {
    const at = messages.findLastIndex((x) => x.messageId === m.messageId);
    if (at === -1) messages.splice(messages.findLastIndex((x) => x.seq < m.seq) + 1, 0, m);
    else if (newerCopy(m, messages[at]!)) messages[at] = m;
    else continue;
    changed = true;
  }
  return changed ? { ...chat, messages } : chat;
};

/**
 * Each message's line, made once: the list is drawn twice a render (all of it, and the filter's) and again on each
 * event, and a line is a markdown parse. A streamed text isn't its message's, so it's made each time.
 */
const lines = new WeakMap<ChatMessage, string>();

const lineOf = (item: ChatItem): string => {
  const m = item.message;
  if (m === undefined || item.text !== m.text) return previewOf(item);
  const known = lines.get(m);
  if (known !== undefined) return known;
  const line = previewOf(item);
  lines.set(m, line);
  return line;
};

/** How many of a chat's newest messages a preview looks through first: an opened chat holds up to 2000. */
const PREVIEW_TAIL = 20;

interface PreviewCacheEntry {
  readonly chat: Chat | undefined;
  readonly latest: readonly ChatMessage[] | undefined;
  readonly sends: readonly import("./desktop").ChatSend[] | undefined;
  readonly me: string | undefined;
  readonly preview: string | undefined;
}
const PREVIEW_CACHE_MAX = 256;
const previewCache = new Map<Key, PreviewCacheEntry>();

const previewFor = (s: Partial<Pick<State, "chats" | "sends" | "latest" | "me">>, key: Key): string | undefined => {
  const rawChat = s.chats?.[key];
  const rawLatest = s.latest?.[key];
  const rawSends = s.sends?.[key];
  const cached = previewCache.get(key);
  if (cached !== undefined && cached.chat === rawChat && cached.latest === rawLatest && cached.sends === rawSends && cached.me === s.me) {
    return cached.preview;
  }
  const chat = knownChat(s, key);
  let result: string | undefined;
  if (chat !== undefined) {
    const sends = rawSends ?? [];
    const newest = (c: Chat): string | undefined => {
      const items = chatItems(c, sends);
      for (let i = items.length - 1; i >= 0; i--) {
        const item = items[i];
        // fleetd's own lines say nothing here, nor does a request answered in the open chat, which still shows it; a
        // message of yours or the lead's moved in from before the chat does.
        if (item === undefined || (item.message !== undefined && !isChatVisible(item.message)) || (item.kind === "event" && (item.message === undefined || !sayable(item.message)))) continue;
        const whose = item.message?.item?.state === "open" ? item.message.for : undefined;
        const line = whose !== undefined && s.me !== undefined && whose.personId !== s.me ? `Waiting on ${whose.name}` : lineOf(item);
        if (line !== "") return line;
      }
      return undefined;
    };
    // Read, with nothing in it to show: "", not undefined, which is "not read yet".
    if (chat.messages.length <= PREVIEW_TAIL) {
      result = newest(chat) ?? "";
    } else {
      const tail = chat.messages.slice(-PREVIEW_TAIL);
      const before = chat.messages.length - PREVIEW_TAIL;
      // A stream whose message is older than the tail isn't the newest line (chatItems would put it last).
      const older = (id: string): boolean => {
        const at = chat.messages.findIndex((m) => m.messageId === id);
        return at !== -1 && at < before;
      };
      const streams = Object.fromEntries(Object.entries(chat.streams).filter(([id]) => !older(id)));
      result = newest({ ...chat, messages: tail, streams }) ?? newest(chat) ?? "";
    }
  }
  if (previewCache.size >= PREVIEW_CACHE_MAX) previewCache.delete(previewCache.keys().next().value as Key);
  previewCache.set(key, { chat: rawChat, latest: rawLatest, sends: rawSends, me: s.me, preview: result });
  return result;
};

/**
 * When you or the lead last wrote in a chat, which is where its row stands: fleetd's own lines, its lead at work and
 * its agents don't move it. The hub's word for it, any message's time, only while none of those is known here.
 */
const wroteAt = (s: Partial<Pick<State, "chats" | "latest">> & Pick<State, "chatStates">, key: Key, project: ProjectSummary): string => {
  const last = [s.chats?.[key]?.messages, s.latest?.[key]].map((known) => known?.findLast(sayable)?.createdAt ?? "").sort()[1];
  return last || s.chatStates[key]?.lastMessageAt || project.lastActivityAt;
};

/** Who spoke last first, as Messages orders chats. */
const byRecent = (a: Row, b: Row): number => b.at.localeCompare(a.at) || a.project.title.localeCompare(b.project.title) || a.key.localeCompare(b.key);

/** Undefined until the projects loaded: not "no projects". The chats read so far give the rows' previews. */
export const lists = (s: Pick<State, "projects" | "chatStates" | "requests" | "billingHeld"> & Partial<Pick<State, "chats" | "sends" | "latest" | "me" | "running" | "machines">> & { readonly starts?: typeof lastStarts }): Lists | undefined => {
  if (s.projects === undefined) return undefined;
  const openByKey = indexOpenRequests(s.requests, s.me);
  const rows = Object.entries(s.projects)
    .map(([key, project]): Row => {
      const chat = s.chatStates[key];
      const held = s.billingHeld?.[leadLaneId(project)];
      const blocked = chat?.leadWorking === true && held !== undefined;
      const bucket = openByKey.get(key);
      const needsMe = waitsOnMe(chat, s.me);
      const stopped = stoppedOf(chat)?.line;
      return {
        key,
        project,
        archived: isArchived(project),
        want: wantFromBucket(bucket, needsMe, stopped, s.machines),
        waiting: waitingFromBucket(bucket, needsMe, stopped, s.machines),
        stopped,
        status: (blocked ? blockedStatus(held) : undefined) ?? chat?.status?.line,
        working: !blocked && chat?.leadWorking === true,
        start: !blocked && chat?.leadWorking === true ? s.starts?.[leadLaneId(project)] : undefined,
        notSent: notSent(s.sends?.[key]),
        approvals: bucket?.approvals.length ?? 0,
        preview: previewFor(s, key),
        running: s.running?.[key] ?? 0,
        empty: (s.chats?.[key]?.messages.length ?? s.latest?.[key]?.length) === 0,
        at: wroteAt(s, key, project),
      };
    })
    .sort(byRecent);
  // An archived project's cards stay open on the hub, and count on the app's icon: its chat shows while one waits.
  const waits = (r: Row): boolean => r.approvals > 0 || cardOpen(s.chatStates[r.key], s.me);
  const shown = rows.filter((r) => !r.archived || waits(r));
  return {
    needsYou: shown.filter(rowNeedsMe),
    chats: shown.filter((r) => !rowNeedsMe(r)),
    archived: rows.filter((r) => r.archived && !waits(r)),
  };
};

/**
 * A row's line, as the desktop's sidebar says it (shared/rowLine.ts): what waits on you, else a message of yours that
 * wasn't sent, else where its lead's start stands, else "Working…" while its lead works, else its lead's status line, else its newest message, else how many of its agents work, else Idle. Empty, its
 * place held, only while its newest messages aren't read yet.
 */
export const rowLine = (row: Pick<Row, "preview" | "working" | "waiting" | "status" | "empty"> & Partial<Pick<Row, "running" | "start" | "notSent" | "stopped">>): RowLine =>
  rowSay({
    stopped: row.stopped,
    waiting: row.waiting,
    notSent: row.notSent,
    start: row.start,
    leadWorking: row.working,
    status: row.status,
    newest: row.preview !== undefined && row.preview !== "" ? row.preview : row.empty ? "No messages yet" : row.preview,
    running: row.running,
  });

/**
 * The chats list's filters, as chat apps' folders: everything, what you haven't read, the chats that wait on you
 * (a question, an approval, a secret), the pinned ones, and the archived ones, which are in none of the others.
 */
export type Filter = "all" | "unread" | "needsYou" | "pinned" | "archived";

export interface ChatRow extends Row {
  readonly pinned: boolean;
  readonly muted: boolean;
  /** Messages from the other side since you last read it. */
  readonly unread: number;
  /** Marked unread by hand: a dot with no count. */
  readonly markedUnread: boolean;
  /** Only its lead's questions light its dot, and the hub can dismiss them all: its menu does. */
  readonly questions: boolean;
  /** The chat's newest seq, as the hub says: what Mark as Read reads up to. */
  readonly lastSeq: number;
}

/**
 * Whether two rows draw the same, every field the same: the list makes its rows anew with each change to the state, and
 * a row that is the same draws nothing again (Chats.tsx).
 */
export const sameChatRow = (a: ChatRow, b: ChatRow): boolean =>
  a === b ||
  (a.key === b.key &&
    a.project === b.project &&
    a.archived === b.archived &&
    a.want === b.want &&
    a.waiting === b.waiting &&
    a.stopped === b.stopped &&
    a.status === b.status &&
    a.working === b.working &&
    a.start === b.start &&
    a.notSent === b.notSent &&
    a.approvals === b.approvals &&
    a.preview === b.preview &&
    a.running === b.running &&
    a.empty === b.empty &&
    a.at === b.at &&
    a.pinned === b.pinned &&
    a.muted === b.muted &&
    a.unread === b.unread &&
    a.markedUnread === b.markedUnread &&
    a.questions === b.questions &&
    a.lastSeq === b.lastSeq);

/**
 * The chats list, in the desktop's order: the pinned ones in the order pinned, then every other chat with what spoke
 * last first. One that waits on you keeps its place, and its line and dot say so. Each says how many messages came since you read it,
 * and whether it's muted (its count goes grey). Archived projects are only under Archived, except while a card of
 * theirs waits. `pinned`: this hub's pins, in the person's order (prefs.ts pinsOf).
 */
export const chatList = (s: Parameters<typeof lists>[0] & Partial<Pick<State, "hub">>, prefs: Prefs, filter: Filter = "all", pinned: readonly Key[] = []): readonly ChatRow[] | undefined => {
  const all = lists(s);
  if (all === undefined) return undefined;
  const pinnedRank = new Map<Key, number>();
  for (let i = 0; i < pinned.length; i++) pinnedRank.set(pinned[i]!, i);
  const mutedSet = new Set(prefs.muted);
  const unreadSet = new Set(prefs.unread);
  const dismisses = s.hub?.phase === "live" && s.hub.features?.includes(QUESTIONS_DISMISS) === true;
  const rows = [...(filter === "archived" ? all.archived : [...all.needsYou, ...all.chats])]
    .map((r): ChatRow => {
      const held = knownChat(s, r.key)?.messages ?? [];
      return {
        ...r,
        pinned: pinnedRank.has(r.key),
        muted: mutedSet.has(r.key),
        unread: unreadCount(prefs, r.key, s.chatStates[r.key]?.lastSeq, held, s.me),
        markedUnread: unreadSet.has(r.key),
        questions: dismisses && r.waiting?.kind === "reply" && questionsWait(s.chatStates[r.key], s.me),
        lastSeq: s.chatStates[r.key]?.lastSeq ?? 0,
      };
    })
    .sort((a, b) => a.pinned && b.pinned ? (pinnedRank.get(a.key) ?? 0) - (pinnedRank.get(b.key) ?? 0) : a.pinned ? -1 : b.pinned ? 1 : byRecent(a, b));
  switch (filter) {
    case "all":
      return rows;
    case "unread":
      return rows.filter((r) => r.unread > 0 || r.markedUnread || rowNeedsMe(r));
    case "needsYou":
      return rows.filter(rowNeedsMe);
    case "pinned":
      return rows.filter((r) => r.pinned);
    case "archived":
      return rows;
  }
};

/** The open approvals, oldest first: the order they were asked in. */
export const approvals = (requests: readonly HumanRequest[] | undefined): readonly HumanRequest[] =>
  (requests ?? []).filter((r) => r.kind === "approval" && r.state === "open").sort((a, b) => a.createdAt.localeCompare(b.createdAt));

/** What an approval asks, as the card's lines: who asks and what, then each field in full, nothing summarised away. */
export interface ApprovalView {
  readonly title: string;
  /** The title in two: the asker ("Ada") and what it wants ("wants to send an email"). */
  readonly who: string;
  readonly wants: string;
  /** Marked on the card: it spends money, can't be undone, or uses a secret. */
  readonly risk: "money" | "irreversible" | "credential" | undefined;
  /**
   * `more`: shown under Details (the raw input behind a preview), or for a command under Show command (the command
   * itself, whose reason, risk and folder stay on the card's face). Everything else that decides the answer (who it
   * reaches, as whom, what it says) is always on the card's face, in full. `prose`: the asker's own words (why), whose
   * `code` spans may be drawn as code; every other field shows exactly as written, backticks and all, as it would go
   * out. `lines`: its \n breaks the line (a body, a block of JSON, a multi-line command); anywhere else a \n is a
   * hidden character. `words`: a command's arguments, each quoted where it needs it, which the card isolates one by one.
   */
  readonly fields: ReadonlyArray<ApprovalField>;
  /** A call through Google: who gets it and what it says, on the card's face above everything else. */
  readonly ask: GoogleAsk | undefined;
  /** Some field holds a character that hides or reorders text (shared/hidden.ts): the card says so, and marks each. */
  readonly hidden: boolean;
}

export interface ApprovalField {
  readonly label: string;
  readonly value: string;
  readonly mono?: boolean;
  readonly more?: boolean;
  readonly prose?: boolean;
  readonly lines?: boolean;
  readonly words?: readonly string[];
}

/**
 * What Copy gives for a field: its exact text (a command's words quoted, as the desktop copies it), never the marks
 * and isolates the card draws it with.
 */
export const fieldCopy = (f: ApprovalField): string => f.value;

const list = (xs: readonly string[] | undefined): string | undefined => (xs === undefined || xs.length === 0 ? undefined : xs.join(", "));

export const approvalView = (r: HumanRequest, projectTitle: string | undefined): ApprovalView => {
  const fields: ApprovalField[] = [];
  const add = (label: string, value: string | undefined, how: Omit<ApprovalField, "label" | "value"> = {}) => {
    if (value !== undefined && value !== "") fields.push({ label, value, ...how });
  };
  const who = projectTitle ?? r.projectRef.projectId;
  const preview = r.permission?.preview;
  const ask = preview === undefined ? undefined : googleAsk(preview);
  let wants: string;
  let risk: ApprovalView["risk"];
  const linked = r.taskGated;
  const command = linked ?? r.gated;
  if (command !== undefined) {
    wants = "wants to run a command";
    risk = command.class;
    add("Why", command.reason, { prose: true, lines: true });
    const words = command.argv.map(shellWord);
    // Linked approvals must show the exact command and destination on the card, not the clipped summary.
    if (linked !== undefined) {
      add("On", linked.machineName === linked.machineId ? linked.machineId : `${linked.machineName} (${linked.machineId})`);
      add("In", linked.cwd, { mono: true });
      add("Command", words.join(" "), { mono: true, words, lines: true });
    } else {
      add("Command", words.join(" "), { mono: true, words, lines: true, more: true });
      add("In", command.cwd === undefined ? undefined : tilde(command.cwd), { mono: true });
      add("On", r.projectRef.machineId);
      add("Secrets", list(r.gated?.secretEnv?.map((e) => e.name)));
    }
  } else if (ask !== undefined && preview !== undefined) {
    wants = `wants to ${ask.wants}`;
    add(EVERYTHING, preview.input, { mono: true, more: true, lines: true });
  } else if (preview !== undefined) {
    // The hub words it to follow "<the project> wants to": "Use create_page on docs".
    wants = `wants to ${preview.title.charAt(0).toLowerCase()}${preview.title.slice(1)}`;
    risk = preview.action === "spend" ? "money" : preview.action === "delete" ? "irreversible" : undefined;
    add("Input", preview.input, { mono: true, more: true, lines: true });
  } else if (r.permission !== undefined) {
    wants = r.permission.site !== undefined ? `wants to visit ${r.permission.site}` : `wants to use ${r.permission.toolName}`;
    add("What", r.permission.summary, { mono: true });
    // The summary is a first line or a path: the input is the rest of the command, or the file's content.
    if (r.permission.input !== undefined) add("Input", JSON.stringify(r.permission.input, null, 2), { mono: true, lines: true });
  } else {
    wants = "asks for approval";
  }
  // A command's text is the workspace's summary of the fields above ("Run … on … in …: why"), so it isn't said again.
  // Nor is a Google call's, which names the tool alone.
  if (command === undefined && ask === undefined) add("Asked", r.text, { lines: true });
  const sent = ask === undefined ? false : [...ask.fields.flatMap((f) => [...f.values, f.from ?? ""]), ...(ask.was?.guests ?? []), ask.was?.place ?? ""].some((v) => hasHidden(v)) || hasHidden(ask.text?.value ?? "", true);
  const hidden = sent || hasHidden(who) || hasHidden(wants) || fields.some((f) => (f.words ?? [f.value]).some((v) => hasHidden(v, f.lines === true)));
  return { title: `${who} ${wants}`, who, wants, risk, fields, ask, hidden };
};

/** The row to a Google call's whole input, as the desktop's card names it. */
const EVERYTHING = "Everything it sends";

/** The card's row that shows its `more` fields and hides them again: a command's own words, a Google call's whole input, or Details. */
export const moreWords = (r: HumanRequest, open: boolean): string =>
  (r.gated ?? r.taskGated) !== undefined || r.permission?.toolName === "Bash" ? (open ? "Hide command" : "Show command") : open ? "Less" : r.permission?.preview !== undefined && googleAsk(r.permission.preview) !== undefined ? EVERYTHING : "Details";

/** An approval in a chat once its card is gone: how it went, in a few words. */
export interface ApprovalOutcome {
  readonly text: string;
  readonly tone: "approved" | "denied" | "failed" | "waiting";
  /** When it was answered, when known. */
  readonly at: string | undefined;
}

/**
 * The line for an approval with no open card: its message's state, or, while that still says open, the answer this
 * phone just gave (`decided`, as the hub took it), so it never reads "waiting" after you answered it.
 */
export const approvalOutcome = (
  item: { readonly state: string; readonly by?: string; readonly byPerson?: PersonRef; readonly note?: string; readonly answeredAt?: string },
  decided: HumanRequest | undefined,
): ApprovalOutcome => {
  const [state, by, note, at] =
    item.state === "open" && decided !== undefined ? [decided.state, decided.answeredBy, undefined, decided.answeredAt] : [item.state, item.by, item.note, item.answeredAt];
  // Their name on a workspace of several; else the device that answered.
  const name = item.byPerson?.name ?? by?.replace(/^human:/u, "");
  const who = name === undefined ? "" : ` by ${name}`;
  switch (state) {
    case "open":
      return { text: "Waiting for approval", tone: "waiting", at: undefined };
    case "approved":
    case "ran":
      return { text: `Approved${who}`, tone: "approved", at };
    case "failed":
      // The hub's note may say "not run" itself ("not run on devbox: …"): said once.
      return { text: note === undefined ? `Approved${who}, but it failed` : /^not run\b/iu.test(note) ? `N${note.slice(1)}` : `Not run: ${note}`, tone: "failed", at };
    case "denied":
      if (by === "hub") return { text: "Expired", tone: "denied", at };
      return { text: note !== undefined && by === undefined ? `Closed: ${note}` : `Denied${who}`, tone: "denied", at };
    default:
      return { text: `${state.charAt(0).toUpperCase()}${state.slice(1)}`, tone: "denied", at };
  }
};

/** A proposed bot's item as its chat has it now, for a sheet over it and an answer just given: `item`, once it isn't loaded. */
export const botItemNow = (s: Pick<State, "chats" | "windows">, chat: Key, item: CommandApprovalItem): CommandApprovalItem => {
  for (const m of [...(s.chats[chat]?.messages ?? []), ...(s.windows[chat]?.window?.messages ?? [])]) {
    if (m.item?.kind === "command_approval" && m.item.requestId === item.requestId) return m.item;
  }
  return item;
};

/**
 * What to tell the person whose answer the workspace didn't take. Nothing for one the card itself says: it isn't theirs
 * to answer, or it was answered already (`invalid`), which its message is about to show.
 */
export const answerProblem = (error: HubError | undefined): { readonly title: string; readonly text: string } | undefined => {
  if (error === undefined || error.code === "forbidden" || error.code === "invalid") return undefined;
  if (error.code === "timeout") return { title: "Your answer isn't confirmed", text: "The workspace hasn't answered yet. It may still have gone through." };
  return { title: "Your answer wasn't sent", text: `${error.message} ${error.fix ?? ""}`.trim() };
};

/** What a proposed bot's card shows (screens/BotCard.tsx), from its message and what this phone knows of it. */
export const botCard = (
  item: CommandApprovalItem,
  made: Proposal,
  s: Pick<State, "projects" | "decided" | "answering" | "answerErrors" | "clones">,
): { readonly stage: BotStage; readonly answering: boolean; readonly settled: boolean; readonly forbidden: boolean; readonly percent: number | undefined; readonly why: string | undefined; readonly key: Key | undefined; readonly by: string | undefined } => {
  // The message may lag the answer this phone just gave.
  const answered = item.state === "open" ? s.decided[item.requestId] : undefined;
  // Its bot by its id alone: with its computer gone as it was approved, another took it.
  const bot = made.projectId === undefined ? undefined : Object.values(s.projects ?? {}).find((p) => p.projectId === made.projectId);
  const stage = botStage({ state: answered?.state ?? item.state, by: answered?.answeredBy ?? item.by, reserved: made.projectId !== undefined, exists: bot !== undefined });
  return {
    stage,
    // Till the workspace says how it went, a link dropped meanwhile included.
    answering: s.answering[item.requestId] === true,
    // Answered already, from elsewhere: nothing to press while its message is on its way.
    settled: s.answerErrors[item.requestId]?.code === "invalid",
    forbidden: s.answerErrors[item.requestId]?.code === "forbidden",
    percent: made.projectId === undefined ? undefined : s.clones[made.projectId],
    why: stage === "failed" ? (answered?.evidence?.split("\n", 1)[0] ?? item.note) : undefined,
    key: bot === undefined ? undefined : keyOf(bot),
    by: item.byPerson?.name,
  };
};
