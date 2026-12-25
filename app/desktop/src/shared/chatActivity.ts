// Pure chat visibility & transient activity status rules shared by desktop, web, and mobile.
// Chat keeps only messages (human, lead, agent/relay) and items waiting on the person (open approval cards,
// open sign-in/secret forms, open 1Password import cards, and held memory rules waiting for an admin's OK), the card a
// new bot was proposed on, which stays and becomes the bot, and, where several people share a workspace, an approval
// one of them answered ("Approved by Ada"). And the line saying who stopped the bot.
// Every other system line passes as a transient status under the lead's bubble and lives in Activity.
import type { ChatActivityKind, ChatMessage, ChatWaitNotice, ModelStop, ProjectChatState } from "./contracts";
import { isBotCard } from "./proposal";

/** How long a quiet transient status (e.g. "Remembered: …", "Stopped the lead.") stays visible before clearing. */
export const TRANSIENT_STATUS_MS = 4_500;

/** A live `chat.activity` event shown transiently under the lead's bubble. */
export interface TransientStatus {
  readonly seq: number;
  readonly label: string;
  readonly detail?: string | undefined;
  readonly kind?: ChatActivityKind | undefined;
  readonly tone?: "quiet" | "warning" | "danger" | undefined;
  readonly endsWait?: true | undefined;
  /** The bot is stopped until a person acts on its model's account: the line holds, with the way to Settings beside it. */
  readonly stop?: ModelStop | undefined;
  /** Event timestamp on the hub's clock (epoch ms). */
  readonly eventMs: number;
  /** Local wall-clock timestamp when the event arrived live in this client (epoch ms). */
  readonly receivedAtMs: number;
}

/** Whether a chat message belongs in the chat view: messages, what currently waits on the person, an approval a person answered on a workspace of several (`byPerson`), new bots' cards, and who stopped the bot. */
export function isChatVisible(m: Pick<ChatMessage, "author" | "item" | "vaultImport" | "remembered" | "stop">): boolean {
  if (m.item !== undefined) return m.item.state === "open" || (m.item.kind === "command_approval" && m.item.byPerson !== undefined) || isBotCard(m.item);
  if (m.vaultImport !== undefined) return m.vaultImport.state === "open";
  if (m.stop) return true;
  if (m.author === "system") return m.remembered?.hold === "waiting";
  return true;
}

/** Whether a message asks the person something that has not ended: it waits on them, or runs what they approved. */
export function isPendingRequest(m: Pick<ChatMessage, "item" | "vaultImport">): boolean {
  return m.item?.state === "open" || m.item?.state === "approved" || m.vaultImport?.state === "open";
}

const ms = (at: string | undefined): number | undefined => {
  if (at === undefined) return undefined;
  const t = Date.parse(at);
  return Number.isNaN(t) ? undefined : t;
};

/** Timestamp (hub epoch ms) of the newest visible final lead message in `messages`, or undefined. */
export function latestLeadAt(messages: readonly Pick<ChatMessage, "author" | "state" | "createdAt" | "item" | "vaultImport" | "remembered">[] | undefined): number | undefined {
  if (messages === undefined) return undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m === undefined) continue;
    if (m.author === "lead" && m.state === "final" && m.item === undefined && m.vaultImport === undefined) {
      return ms(m.createdAt);
    }
  }
  return undefined;
}

/** The words of the newest line kept for a stopped turn (`ChatMessage.stop`): a status that says the same isn't shown beside it. */
export const keptStop = (messages: readonly Pick<ChatMessage, "stop" | "text">[] | undefined): string | undefined => messages?.findLast((m) => m.stop)?.text;

/** Problem statuses where the lead cannot run stay visible in the status slot until the person sends again or the lead works. */
export const isStickyStatus = (s: Pick<TransientStatus, "endsWait" | "tone">): boolean =>
  s.endsWait === true && (s.tone === "warning" || s.tone === "danger");

/** When a transient status automatically expires on the local clock (epoch ms), or undefined if sticky. */
export const transientStatusExpiryMs = (s: TransientStatus | undefined): number | undefined =>
  s === undefined || isStickyStatus(s) ? undefined : s.receivedAtMs + TRANSIENT_STATUS_MS;

/** Whether `me` can end a stop: whose own sign-in it is, else an owner or admin. A question open beside it changes nothing. */
export const endsStop = (stop: ModelStop | undefined, me: string | undefined, admin: boolean): boolean =>
  stop !== undefined && (stop.person === undefined ? admin : stop.person === me);

/** Why the bot is stopped until a person acts (its model key has no credit, or its sign-in ended), as its hub says now. */
export const stoppedOf = (state: Pick<ProjectChatState, "waitEndedNotice"> | undefined): ModelStop | undefined => state?.waitEndedNotice?.stop;

/** Projects a hub-persisted `ProjectChatState.waitEndedNotice` into a sticky `TransientStatus`. */
export function noticeStatusOf(notice: ChatWaitNotice | undefined): TransientStatus | undefined {
  if (notice === undefined) return undefined;
  const eventMs = ms(notice.at);
  if (eventMs === undefined) return undefined;
  return {
    seq: 0,
    label: notice.label,
    kind: "lead",
    tone: notice.tone,
    endsWait: true,
    ...(notice.stop === undefined ? {} : { stop: notice.stop }),
    eventMs,
    receivedAtMs: eventMs,
  };
}

/** Chooses the newest transient status between a live `chat.activity` event and a persisted `waitEndedNotice`. A stop is
 * the hub's to say as long as it stands, and over the moment its state no longer does. */
export function pickTransientStatus(live: TransientStatus | undefined, persisted: ChatWaitNotice | undefined): TransientStatus | undefined {
  const fallback = noticeStatusOf(persisted);
  if (live === undefined || live.stop !== undefined || fallback?.stop !== undefined) return fallback;
  if (fallback === undefined) return live;
  return live.eventMs >= fallback.eventMs ? live : fallback;
}

/**
 * Returns `status` while it should currently show under the lead's bubble, or undefined once superseded or expired.
 */
export function activeTransientStatus(
  status: TransientStatus | undefined,
  opts: {
    readonly nowMs: number;
    readonly working?: boolean | undefined;
    readonly sending?: boolean | undefined;
    readonly askedMs?: number | undefined;
    readonly latestLeadMs?: number | undefined;
    readonly kept?: string | undefined;
  },
): TransientStatus | undefined {
  if (status === undefined || status.label === opts.kept) return undefined;
  if (status.stop !== undefined) return opts.working === true ? undefined : status;
  // An in-flight send or newer message from the person supersedes any earlier status.
  if (opts.sending === true) return undefined;
  if (opts.askedMs !== undefined && opts.askedMs > status.eventMs) return undefined;
  if (isStickyStatus(status)) {
    if (opts.working === true) return undefined;
    if (opts.latestLeadMs !== undefined && opts.latestLeadMs > status.eventMs) return undefined;
    return status;
  }
  // A newer lead reply supersedes quiet statuses from before it.
  if (opts.latestLeadMs !== undefined && opts.latestLeadMs > status.eventMs) return undefined;
  return opts.nowMs - status.receivedAtMs < TRANSIENT_STATUS_MS ? status : undefined;
}
