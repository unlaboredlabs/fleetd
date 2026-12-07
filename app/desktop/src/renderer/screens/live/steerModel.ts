// Steering one agent mid-run, pure: which key sends which way, and what a steer's receipt says. The hub decides every
// stage from the agent's own frames (steer_send, order_get, steer.*); these only word them. A steer speaks for the
// person, so it goes with the app's own key, as chat does. The lead's are chat messages (chat_send's `now`).

import { STEER_TEXT_MAX, type Steer, type SteerMode } from "../../../shared/contracts";
import { sendsOn, type KeyLike } from "../chat/composerModel";

export type SteerKey = KeyLike & { readonly metaKey: boolean; readonly ctrlKey: boolean };

/** Enter: at the agent's next step. ⌘Enter (Ctrl+Enter off macOS): stop its current step and deliver now. */
export const steerModeOn = (e: SteerKey): SteerMode | undefined => {
  if (!sendsOn(e)) return undefined;
  return e.metaKey || e.ctrlKey ? "now" : "queue";
};

/** The lead composer: ⌘Enter while the lead works sends now (it stops its step); every other send is a plain message. */
export const composerSendOn = (e: SteerKey, leadWorking: boolean): "now" | "chat" | undefined => {
  const mode = steerModeOn(e);
  if (mode === undefined) return undefined;
  return mode === "now" && leadWorking ? "now" : "chat";
};

/** steer_send's limit on a steer's text (SteerText). */
export const STEER_MAX = STEER_TEXT_MAX;

/** Why these words can't go as a steer, or undefined when they can. */
export const steerTooLong = (text: string): string | undefined =>
  text.length > STEER_MAX ? `A steer is at most ${STEER_MAX.toLocaleString("en-US")} characters; this is ${text.length.toLocaleString("en-US")}.` : undefined;

/** `S12` → 12, for newest first. */
const nOf = (id: string): number => Number(id.slice(1)) || 0;

/** An order's steers (order_get) that went to its task `taskId`. */
export const steersFor = (steers: readonly Steer[] | undefined, taskId: string): readonly Steer[] | undefined =>
  steers?.filter((s) => "taskId" in s.target && s.target.taskId === taskId);

/**
 * The receipts under an agent's box: what this box sent (its own answer until the list has it), then the person's
 * other steers to it the hub lists. Newest first, at most `max`.
 */
export function receiptsToShow(listed: readonly Steer[] | undefined, sent: readonly Steer[], max = 3): readonly Steer[] {
  const byId = new Map<string, Steer>();
  for (const s of sent) byId.set(s.id, s);
  for (const s of listed ?? []) if (s.by.kind === "human") byId.set(s.id, s);
  return [...byId.values()].toSorted((a, b) => nOf(b.id) - nOf(a.id)).slice(0, max);
}

export interface SteerReceipt {
  readonly tone: "quiet" | "warn" | "bad";
  readonly line: string;
  /** The agent's reply that acknowledged it, as it wrote it. */
  readonly quote?: string;
  /** Why it failed, in the hub's words, behind Details. */
  readonly detail?: string;
  /** Still queued: it can be taken back. */
  readonly withdraw: boolean;
}

/** One steer's receipt, state first. "It" is the agent it went to. */
export function steerReceipt(s: Steer): SteerReceipt {
  const quiet = (line: string, more: Partial<SteerReceipt> = {}): SteerReceipt => ({ tone: "quiet", line, withdraw: false, ...more });
  switch (s.stage) {
    case "queued": {
      // detail is the hub's own words on why it waits; it names ids, so it is read, never shown.
      const line = s.detail?.startsWith("queued until")
        ? "Queued: it gets this when it starts"
        : s.detail?.startsWith("waiting for")
          ? "Queued: its computer is offline; this goes when it’s back"
          : s.mode === "now"
            ? "Stopping its current step…"
            : "Queued: it reads this at its next step";
      return quiet(line, { withdraw: true });
    }
    case "delivered":
      switch (s.how) {
        case "stopped":
          return quiet("Delivered: it stopped its step to read this");
        case "boundary":
          return quiet("Delivered after its running step");
        case "turn":
          return quiet("Delivered: it started on this");
        default:
          return quiet("Delivered");
      }
    case "acknowledged":
      return quiet("Acknowledged", s.ackExcerpt === undefined ? {} : { quote: s.ackExcerpt });
    case "unacknowledged":
      return { tone: "warn", line: "Delivered, but it hasn’t replied to it", withdraw: false };
    case "withdrawn":
      return quiet("Withdrawn: it never saw this");
    case "expired":
      return { tone: "bad", line: "Not delivered: its computer stayed offline too long", withdraw: false };
    case "failed":
      return { tone: "bad", line: "Didn’t reach it", ...(s.detail === undefined ? {} : { detail: s.detail }), withdraw: false };
  }
}

/** Why a steer didn't go, in one plain sentence. */
export function steerFailed(code: string): string {
  switch (code) {
    case "forbidden":
      return "This app isn’t allowed to steer this bot’s agents.";
    case "offline":
    case "disconnected":
      return "Not connected to the workspace, so it wasn’t sent.";
    case "timeout":
      return "The workspace didn’t answer; it may still have received it. Check its receipt before sending again.";
    case "invalid":
    case "not_found":
      return "It isn’t running now, so it wasn’t sent.";
    default:
      return "Couldn’t send it. Try again.";
  }
}
