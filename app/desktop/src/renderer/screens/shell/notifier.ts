// Notifications, only for what needs the person: what the hub marks with `attention` (its rules, not ours: a machine
// down under running work, a usage limit), the lead waiting on you (your yes, a secret, your reply), and the lead done
// with what you asked. Several people share a bot: each hears only of their own. Routine progress (agents starting and
// finishing, PRs, the lead's own wakes) never alerts. This decides when the OS may show one: at most one per the hub's
// coalescing window with the rest folded in as "+N more", but something new that waits on you shows at once; inside the
// hub's quiet windows only urgent items. No clock and no I/O, so it is unit-tested; the shell posts what `due` returns.
import type { NotifyTarget } from "../../../shared/app";
import type { ProjectChatState } from "../../../shared/contracts";
import { waitsOnMe } from "../../src/data/selectors";
import type { ProjectKey } from "./routes";

/** When the hub's notify policy can't be read (an older hub): the hub's own defaults, minus quiet hours. */
const FALLBACK_COALESCE_MS = 20 * 60_000;

export interface Policy {
  readonly coalesceMs: number;
  /** [from, to) in epoch ms. */
  readonly quiet: ReadonlyArray<readonly [number, number]>;
}

export const FALLBACK_POLICY: Policy = { coalesceMs: FALLBACK_COALESCE_MS, quiet: [] };

const record = (value: unknown): Readonly<Record<string, unknown>> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

/** fleetd_status.notify (`{coalesceSec, quiet: [{from, to}]}`), or null when it isn't one. */
export const policyFrom = (output: unknown): Policy | null => {
  const out = record(output);
  const coalesceSec = out?.["coalesceSec"];
  const quiet = out?.["quiet"];
  if (typeof coalesceSec !== "number" || !Array.isArray(quiet)) return null;
  const windows: Array<readonly [number, number]> = [];
  for (const w of quiet) {
    const from = Date.parse(String(record(w)?.["from"]));
    const to = Date.parse(String(record(w)?.["to"]));
    if (Number.isFinite(from) && Number.isFinite(to)) windows.push([from, to]);
  }
  return { coalesceMs: coalesceSec * 1000, quiet: windows };
};

export const quietAt = (policy: Policy, now: number): boolean => policy.quiet.some(([from, to]) => now >= from && now < to);

/** The hub only sends the window under way and the next; past the last one, ask again. */
export const policyStale = (policy: Policy, now: number): boolean => {
  const last = policy.quiet.at(-1);
  return last !== undefined && now >= last[1];
};

/** The parts of a hub event this reads. */
export interface AttentionEvent {
  readonly type: string;
  readonly summary: string;
  readonly attention: "loud" | "urgent" | null;
  /** The project it is about, when it names one: clicking it opens that project's chat. */
  readonly project: ProjectKey | null;
  /** The chat message it is about, when the event carries one. */
  readonly messageId: string | null;
  /** It started to wait on you with this event: it shows at once, whatever was sent before it. */
  readonly now?: boolean;
}

/** The kinds Settings → General → Notifications turns on and off. */
export type NotifyKind = "reply" | "approval" | "done" | "machine" | "other";

/** The synthetic event type of "finished what you asked" (Requests). */
const FINISHED = "chat.finished";

const MACHINE_TYPES = ["machine.", "doctor.", "usage."];

/** Which kind a hub event is: the lead asking you, a command or secret to answer, the lead done, a machine, or else. */
export const kindOf = (type: string): NotifyKind =>
  type === "chat.waiting"
    ? "reply"
    : type === FINISHED
      ? "done"
      : type.startsWith("request.") || type === "thread.waiting"
        ? "approval"
        : MACHINE_TYPES.some((p) => type.startsWith(p))
          ? "machine"
          : "other";

/**
 * Whether an event names whom it is for (`data.people`, a deleted bot's other people) and `me` isn't one of them: no
 * notification here. Without a person known (a workspace from before people), it is everyone's.
 */
export const forOthers = (event: Readonly<Record<string, unknown>>, me: string | undefined): boolean => {
  const people = record(event["data"])?.["people"];
  return me !== undefined && Array.isArray(people) && !people.includes(me);
};

/** Reads a hub event (the /app protocol's HubEvent) defensively: anything off-shape is not for attention. */
export const attentionEvent = (event: Readonly<Record<string, unknown>>): AttentionEvent | null => {
  const data = record(event["data"]);
  const attention = event["attention"];
  // A request that opens is told by the chat that then waits (Requests), which says whom it waits on.
  if ((attention !== "loud" && attention !== "urgent") || event["type"] === "request.opened") return null;
  // chat.message names the project in `data.projectRef`; other events at the top level.
  const ref = record(data?.["projectRef"]);
  const machineId = ref?.["machineId"] ?? event["machineId"];
  const projectId = ref?.["projectId"] ?? event["projectId"];
  const messageId = data?.["messageId"];
  return {
    type: typeof event["type"] === "string" ? event["type"] : "",
    summary: typeof event["summary"] === "string" ? event["summary"] : "",
    attention,
    project: typeof machineId === "string" && typeof projectId === "string" ? { machineId, projectId } : null,
    messageId: typeof messageId === "string" ? messageId : null,
  };
};

const projectOf = (data: Readonly<Record<string, unknown>> | null): ProjectKey | null => {
  const ref = record(data?.["projectRef"]);
  const machineId = ref?.["machineId"];
  const projectId = ref?.["projectId"];
  return typeof machineId === "string" && typeof projectId === "string" ? { machineId, projectId } : null;
};

/** Who wrote a chat message, by its event: in the message itself, or beside one too long to come with it. */
const writerOf = (data: Readonly<Record<string, unknown>> | null): string | undefined => {
  const id = record(record(data?.["message"])?.["person"])?.["personId"] ?? data?.["personId"];
  return typeof id === "string" ? id : undefined;
};

/** The cards open for `me` in a chat's state: message id to kind. */
const cardsOf = (data: Readonly<Record<string, unknown>> | null, me: string | undefined): ReadonlyMap<string, string> => {
  const open = data?.["openItems"];
  const cards = new Map<string, string>();
  for (const item of Array.isArray(open) ? open : []) {
    const card = record(item);
    const whose = card?.["for"];
    if (typeof card?.["messageId"] === "string" && (typeof whose !== "string" || me === undefined || whose === me)) cards.set(card["messageId"], String(card["kind"]));
  }
  return cards;
};

const cardWords = (kind: string | undefined): string => (kind === "secret_request" ? "Asks for a secret" : "Asks for your approval");

/**
 * What a bot's chat has for you (`me`, hub_info's; not known: everything is), fed every hub event.
 *
 * What waits on you: a card or a question of yours, said when it starts to wait (`now`), and again, within the window,
 * when the chat changes while it still does.
 *
 * "Finished what you asked": per project, a message of yours, then the lead at work, then the lead idle
 * without asking you anything (asking is the reply kind's notification). Someone else's message is theirs to hear
 * about, and the lead's own wakes (an agent done, a PR merged) start no request. `working` is the lead's state as the
 * app knew it when you wrote, so a message sent mid-turn (a steer) counts that turn.
 */
export class Requests {
  readonly #open = new Map<string, "asked" | "working">();
  /** The cards each chat waits on you with; no entry: it doesn't wait on you. */
  readonly #waits = new Map<string, ReadonlyMap<string, string>>();
  /** The chats where a request that costs money or can't be undone just opened: its card comes with the chat's state. */
  readonly #urgent = new Set<string>();

  see(event: Readonly<Record<string, unknown>>, working: (project: ProjectKey) => boolean, me?: string): AttentionEvent | null {
    const data = record(event["data"]);
    if (event["type"] === "request.opened") {
      if (event["attention"] === "urgent") this.#urgent.add(`${String(event["machineId"])}/${String(event["projectId"])}`);
      return null;
    }
    const project = projectOf(data);
    if (project === null) return null;
    const key = `${project.machineId}/${project.projectId}`;
    if (event["type"] === "chat.message") {
      const writer = writerOf(data);
      const mine = data?.["author"] === "human" && (me === undefined || writer === undefined || writer === me);
      if (mine && !this.#open.has(key)) this.#open.set(key, working(project) ? "working" : "asked");
      return null;
    }
    if (event["type"] !== "chat.waiting") return null;
    const asks = waitsOnMe((data ?? undefined) as ProjectChatState | undefined, me);
    const finished = this.#finished(key, data?.["leadWorking"] === true, asks);
    // The state after a request opened has its card, yours or someone else's.
    const urgent = this.#urgent.delete(key);
    if (asks) return this.#asking(key, project, cardsOf(data, me), urgent);
    this.#waits.delete(key);
    return finished ? { type: FINISHED, summary: "Finished what you asked", attention: "loud", project, messageId: null } : null;
  }

  #finished(key: string, working: boolean, asks: boolean): boolean {
    const state = this.#open.get(key);
    if (state === undefined) return false;
    if (working) {
      this.#open.set(key, "working");
      return false;
    }
    // Idle before the lead took your message up (your send cleared a question): still waiting for the turn.
    if (state === "asked" && !asks) return false;
    this.#open.delete(key);
    return state === "working" && !asks;
  }

  #asking(key: string, project: ProjectKey, cards: ReadonlyMap<string, string>, urgent: boolean): AttentionEvent {
    const before = this.#waits.get(key);
    this.#waits.set(key, cards);
    const card = [...cards].find(([id]) => before?.has(id) !== true);
    if (card === undefined) return { type: "chat.waiting", summary: "Waits for your reply", attention: "loud", project, messageId: null, now: before === undefined };
    return { type: "request.opened", summary: cardWords(card[1]), attention: urgent ? "urgent" : "loud", project, messageId: card[0], now: true };
  }
}

export interface Notification {
  readonly title: string;
  readonly body: string;
  readonly target: NotifyTarget;
}

interface Pending {
  readonly line: string;
  readonly urgent: boolean;
  readonly project: ProjectKey | null;
  readonly messageId: string | null;
  /** A machine's (machine.*, doctor.*, usage.*) opens Machines, which explains it. */
  readonly kind: NotifyKind;
  /** It just started to wait on you: not held back by what was sent before. */
  readonly now: boolean;
}

/** What `due` asks of the app beyond the policy. Left out: nobody is looking, every kind is on, no names. */
export interface DueContext {
  /** False for a project whose lead no longer waits for you (you answered meanwhile); true while that isn't known.
   * Asked only of a question or a request. */
  readonly stillNeeded: (project: ProjectKey) => boolean;
  /** You have that project's chat in front of you (the window focused on it): no alert for what you can see. */
  readonly looking?: (project: ProjectKey) => boolean;
  /** Settings → General → Notifications has this kind on. */
  readonly enabled?: (kind: NotifyKind) => boolean;
  /** The project's name, for the title of a notification about one project. */
  readonly nameOf?: (project: ProjectKey) => string | undefined;
  /** The bot's own words for it: how its answer begins, its question, what its card is for. Left out or not known:
   * the event's summary. */
  readonly wordsOf?: (project: ProjectKey, kind: NotifyKind) => string | undefined;
}

const oneLine = (text: string, max: number): string => {
  const flat = text.split(/\s+/u).filter(Boolean).join(" ");
  // By grapheme, so a cut never splits an emoji or an accented letter.
  const chars = Array.from(new Intl.Segmenter().segment(flat), (g) => g.segment);
  return chars.length <= max ? flat : `${chars.slice(0, max - 1).join("")}…`;
};

const sameKey = (a: ProjectKey | null, b: ProjectKey | null): boolean =>
  a !== null && b !== null && a.machineId === b.machineId && a.projectId === b.projectId;

export class Notifier {
  #pending: Array<Pending> = [];
  #lastSent: number | null = null;

  push(event: AttentionEvent): void {
    if (event.attention === null) return;
    const kind = kindOf(event.type);
    // An open secret or command also makes the lead wait on you: one item for it, the one that says what it is.
    const about = (p: Pending) => sameKey(p.project, event.project);
    if (kind === "reply" && event.now !== true && this.#pending.some(about)) return;
    if (kind === "reply" || kind === "approval") this.#pending = this.#pending.filter((p) => p.kind !== "reply" || !about(p));
    this.#pending.push({
      line: oneLine(event.summary, 140),
      urgent: event.attention === "urgent",
      project: event.project,
      messageId: event.messageId,
      kind,
      now: event.now === true,
    });
  }

  /** What to show now, if anything. Items the context rules out are dropped for good. */
  due(now: number, policy: Policy, ctx: DueContext): Notification | null {
    this.#pending = this.#pending.filter((p) => {
      if (!(ctx.enabled?.(p.kind) ?? true)) return false;
      // Machines aren't a chat you can be looking at or answer.
      if (p.project === null || p.kind === "machine") return true;
      const answered = (p.kind === "reply" || p.kind === "approval") && !ctx.stillNeeded(p.project);
      return !answered && !(ctx.looking?.(p.project) ?? false);
    });
    const quiet = quietAt(policy, now);
    const sendable = (p: Pending) => !quiet || p.urgent;
    const held = this.#lastSent !== null && now - this.#lastSent < policy.coalesceMs;
    if (!this.#pending.some((p) => sendable(p) && (!held || p.now))) return null;
    // What just started to wait on you is the line it says; the rest are counted after it.
    const send = this.#pending.filter(sendable).sort((a, b) => Number(b.now) - Number(a.now));
    this.#pending = this.#pending.filter((p) => !sendable(p));
    this.#lastSent = now;
    const [first, ...rest] = send;
    if (first === undefined) return null;
    const words = first.project === null ? undefined : ctx.wordsOf?.(first.project, first.kind);
    const line = words === undefined ? first.line : oneLine(words, 140);
    const body = rest.length === 0 ? line : `${line} (+${rest.length} more)`;
    const one = first.project !== null && send.every((p) => sameKey(p.project, first.project)) ? first.project : null;
    const machine = first.kind === "machine";
    // Several projects: the first that needs you; the sidebar marks the rest.
    const lead = send.find((p) => p.project !== null && p.kind !== "machine")?.project ?? null;
    const target: NotifyTarget =
      one !== null && !machine
        ? {
            kind: "chat",
            machineId: one.machineId,
            projectId: one.projectId,
            // The message only when it is the one thing this notification is about.
            ...(rest.length === 0 && first.messageId !== null ? { messageId: first.messageId } : {}),
          }
        : send.every((p) => p.kind === "machine")
          ? { kind: "machines" }
          : lead !== null
            ? { kind: "chat", machineId: lead.machineId, projectId: lead.projectId }
            : { kind: "home" };
    const name = one !== null && !machine ? ctx.nameOf?.(one) : undefined;
    return { title: name ?? "fleetd needs you", body, target };
  }
}
