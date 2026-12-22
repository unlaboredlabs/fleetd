// What the lead is waiting on you for, in a few words, for the quiet line above the composer: an open approval or
// secret first (the lead can't go on without it), loaded or not, and a bot memory line held for your OK as an admin, else the questions of its newest message since you last wrote that
// asks any; nothing when it asks nothing. Below all of that, what there is to look at: the messages the lead nudged
// you about (a showcase, something to try, a risk), until seen. Pure.
import { overtakenIntro, questionParts } from "../../../shared/chatQuestions";
import type { ChatOpenItem, ChatOpenNudge } from "../../../shared/contracts";
import { approvalNoun, toApprove } from "../../../shared/rowLine";
import type { ChatItem } from "../../src/data/chat";
import { bubblesOf } from "./bubbles";
import { plural, shortClock } from "./format";
import { dayLabel, isMine } from "./model";

/** One place Show goes: an item, and in a lead message the bubble that asks. */
export interface WaitTarget {
  readonly id: string;
  /** The bubble's key (bubblesOf); absent for an approval or a secret, which are one card. */
  readonly part?: string | undefined;
}

export interface Waiting {
  /** "2 questions, asked at 09:02", "1 new bot to approve". */
  readonly what: string;
  /** Where Show goes, a press each, in the chat's order; none when it isn't loaded (paged away). */
  readonly targets: readonly WaitTarget[];
  /** The lead message whose questions these are: ones you may hide from the bar. Absent for an approval or a secret, which the lead can't go on without. */
  readonly question?: string | undefined;
}

/** What the chat knows beyond its loaded items. */
export interface Unloaded {
  /** Older pages aren't loaded. */
  readonly older: boolean;
  /** The hub's open items (ProjectChatState.openItems), on any page. */
  readonly open?: readonly ChatOpenItem[] | undefined;
}

const openItem = (i: ChatItem): boolean => (i.kind === "secret" || i.kind === "gated") && i.message?.item?.state === "open";

const when = (iso: string, nowMs: number, timeZone?: string): string => {
  const clock = shortClock(iso, timeZone);
  const day = dayLabel(iso, nowMs, timeZone);
  if (day === "Today") return `at ${clock}`;
  return `${day === "Yesterday" ? "yesterday" : day} at ${clock}`;
};

export function waitingOn(items: readonly ChatItem[], { older, open: away = [] }: Unloaded, nowMs: number, timeZone?: string, me?: string): Waiting | undefined {
  // A loaded item goes by its own state, which may be newer than the hub's list; the rest by the list, oldest first,
  // which comes before what's loaded.
  const loaded = new Set(items.map((i) => i.id));
  // What waits on a teammate (its `for`) shows in the chat, not here.
  const mine = (person: string | undefined) => person === undefined || me === undefined || person === me;
  const unloaded = away.filter((o) => !loaded.has(o.messageId) && (o.kind === "command_approval" || o.kind === "secret_request") && mine(o.for));
  // A secure input is a secret too, said as what it is once its page is loaded.
  const kindOf = (i: ChatItem) => {
    const item = i.message?.item;
    if (i.kind !== "gated") {
      if (item?.kind !== "secret_request" || item.secureInput === undefined) return "secret";
      return item.secureInput.signIn === undefined ? "input" : "signIn";
    }
    return "command";
  };
  // A held memory line is one item per admin: the one for you, loaded or not, as long as the hub lists it.
  const held = away.filter((o) => o.kind === "memory_hold" && o.for !== undefined && mine(o.for)).map((o) => ({ id: o.messageId, kind: "memory" }));
  const open = [
    ...unloaded.map((o) => ({ id: o.messageId, kind: o.kind === "command_approval" ? "command" : "secret" })),
    ...items.filter((i) => openItem(i) && mine(i.message?.for?.personId)).map((i) => ({ id: i.id, kind: kindOf(i) })),
    ...held,
  ];
  if (open.length > 0) {
    const count = (kind: string) => open.filter((i) => i.kind === kind).length;
    const loadedItem = new Map(items.map((i) => [i.id, i.message?.item]));
    const approvals = open.flatMap((i) => {
      if (i.kind !== "command") return [];
      const item = loadedItem.get(i.id);
      return [approvalNoun(item?.kind === "command_approval" ? item : undefined)];
    });
    const [signIns, inputs, secrets, memory] = [count("signIn"), count("input"), count("secret"), count("memory")];
    const parts = [
      approvals.length > 0 ? toApprove(approvals) : "",
      memory > 0 ? `${plural(memory, "memory line")} to keep or not` : "",
      signIns > 0 ? `${plural(signIns, "sign-in")} to fill in` : "",
      inputs > 0 ? `${plural(inputs, "secure input")} to enter` : "",
      secrets > 0 ? `${plural(secrets, "secret")} to enter` : "",
    ];
    return { what: parts.filter((p) => p !== "").join(", "), targets: open.map((i) => ({ id: i.id })) };
  }
  const answered = new Map<string, Set<number>>();
  const intro = overtakenIntro(items.flatMap((item) => item.message ?? []));
  for (const ask of items.toReversed()) {
    if (ask.kind !== "message" || ask.id === intro) continue;
    if (ask.author === "human") {
      const reply = ask.message?.replyTo ?? ask.replyTo;
      if (reply !== undefined) {
        const parts = answered.get(reply.messageId) ?? new Set<number>();
        answered.set(reply.messageId, parts.add(reply.part));
      } else if (isMine(ask, me)) return undefined;
      continue;
    }
    if (ask.author !== "lead" || !mine(ask.message?.for?.personId)) continue;
    if (ask.state === "streaming") continue;
    const asking = questionParts(ask.text, ask.message?.parts).filter(({ part }) => !answered.get(ask.id)?.has(part));
    if (asking.length === 0) continue;
    const n = asking.reduce((sum, b) => sum + b.count, 0);
    return { what: `${plural(n, "question")}, asked ${when(ask.at, nowMs, timeZone)}`, targets: asking.map((b) => ({ id: ask.id, part: String(b.part) })), question: ask.id };
  }
  // A plain status line asks nothing; only a page not loaded can hold the wait, and only if you haven't written since.
  return older ? { what: "a reply", targets: [] } : undefined;
}

/** A message worth a look, still waiting: where Show goes, and what to look at there. */
export interface LookAt extends WaitTarget {
  readonly reason: string;
  /** This flag of it (`id` and when it was flagged): one flagged again after it was seen is a new one. */
  readonly key: string;
}

/** A flag's key: its message, and when it was flagged. */
export const lookKey = (id: string, at: string): string => `${id} ${at}`;

/** How long a nudge waits to be seen (contracts CHAT_NUDGE_MS); past it, it fades on its own. */
export const NUDGE_MS = 24 * 60 * 60_000;

/** Whether two lists say the same: the same flags, going to the same bubbles, for the same reasons. */
export const sameLooks = (a: readonly LookAt[], b: readonly LookAt[]): boolean =>
  a.length === b.length && a.every((l, i) => l.key === b[i]?.key && l.part === b[i].part && l.reason === b[i].reason);

/**
 * What there is to look at, oldest first: the hub's waiting nudges, less those this app cleared since (seen or
 * dismissed, by their key), those a loaded message says no longer wait (that same flag of it), and those a day old.
 * Show goes to a lead message's first bubble.
 */
export function lookingAt(nudges: readonly ChatOpenNudge[] | undefined, items: readonly ChatItem[] | undefined, cleared: ReadonlySet<string>, nowMs: number): readonly LookAt[] {
  if (nudges === undefined) return [];
  const loaded = new Map((items ?? []).map((i) => [i.id, i]));
  return nudges.flatMap((n) => {
    const item = loaded.get(n.messageId);
    const key = lookKey(n.messageId, n.at);
    const flag = item?.message?.nudge;
    const done = cleared.has(key) || (flag?.at === n.at && flag.cleared !== undefined) || nowMs - Date.parse(n.at) >= NUDGE_MS;
    if (done) return [];
    const part = item?.kind === "message" ? bubblesOf(item)[0]?.key : undefined;
    return [{ id: n.messageId, part, reason: n.reason, key }];
  });
}
