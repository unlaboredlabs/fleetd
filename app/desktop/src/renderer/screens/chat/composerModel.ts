// The chat composer's words and rules, pure. One box: the hub decides whether a message starts the lead's turn or
// reaches it mid-turn as a steer (chat_send, or with ⌘Enter `now`, which stops its step), so the composer only says
// which to expect.

import { CHAT_TEXT_MAX, type ChatDelivery, type SteerMode } from "../../../shared/contracts";
import type { HubError } from "../../../shared/hub";
import { UNSURE, UPLOAD_CUT } from "../../src/data/chat";
import { returnIsNewLine } from "../../ui/lib/touch";

export interface KeyLike {
  readonly key: string;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  /** An IME is composing: Enter picks a candidate, it never sends. */
  readonly isComposing: boolean;
}

/** Enter sends; Shift+Enter (or Alt+Enter) is a newline. */
export const sendsOn = (e: KeyLike): boolean => e.key === "Enter" && !e.shiftKey && !e.altKey && !e.isComposing;

/** ⌘Enter, as this platform writes it. */
export const nowKeys = (): string => (window.fleetd.platform === "darwin" ? "⌘↩" : "Ctrl+↩");

export type SteerKey = KeyLike & { readonly metaKey: boolean; readonly ctrlKey: boolean };

/** Enter: at the agent's next step. ⌘Enter (Ctrl+Enter off macOS): stop its current step and deliver now. */
export const steerModeOn = (e: SteerKey): SteerMode | undefined => {
  if (!sendsOn(e)) return undefined;
  if (e.metaKey || e.ctrlKey) return "now";
  return returnIsNewLine() ? undefined : "queue";
};

/** The lead composer: ⌘Enter while the lead works sends now (it stops its step); every other send is a plain message. */
export const composerSendOn = (e: SteerKey, leadWorking: boolean): "now" | "chat" | undefined => {
  const mode = steerModeOn(e);
  if (mode === undefined) return undefined;
  return mode === "now" && leadWorking ? "now" : "chat";
};

/** ↑ with nothing in the box (no words, no files) brings back your last message, as in a shell. */
export const recallsOn = (e: KeyLike & { readonly metaKey: boolean; readonly ctrlKey: boolean }, box: { readonly text: string; readonly attached: readonly unknown[] }): boolean =>
  e.key === "ArrowUp" && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey && !e.isComposing && box.text === "" && box.attached.length === 0;

/** chat_send's limit on a message's text (ChatSendInput.text, JSON string length); more goes in as a file. */
export const MAX_CHARS = CHAT_TEXT_MAX;

/** The trimmed text, or why it can't be sent. "1 go" and "nvm" are messages like any other, and so are files alone. */
export function checkMessage(text: string, attachments: number): { ok: true; text: string } | { ok: false; reason: string } {
  const t = text.trim();
  if (t === "" && attachments === 0) return { ok: false, reason: "" };
  if (t.length > MAX_CHARS) return { ok: false, reason: `A message is at most ${MAX_CHARS.toLocaleString("en-US")} characters; this is ${t.length.toLocaleString("en-US")}. Attach the rest as a file.` };
  return { ok: true, text: t };
}

/** What a sent message's line says, quietly: where it is, or why it isn't there. */
export type Receipt =
  | { readonly kind: "quiet"; readonly line: string; readonly acts?: readonly Act[] }
  | { readonly kind: "warn"; readonly line: string; readonly acts: readonly Act[] }
  | { readonly kind: "bad"; readonly line: string; readonly detail?: string; readonly acts: readonly Act[] };

export type Act = "resend" | "edit" | "dismiss";

export const ACT_LABEL: Readonly<Record<Act, string>> = { resend: "Resend", edit: "Edit", dismiss: "Dismiss" };

/** A message of yours as the layer holds it (selectChat's item). */
export interface Sendable {
  readonly state: "sent" | "streaming" | "pending" | "queued" | "reconnecting" | "unanswered" | "failed";
  readonly error?: HubError | undefined;
  /**
   * How it reached the lead (ChatMessage.delivery): it started a turn, joined the running one, stopped the running
   * step (`now`), or waits for one.
   */
  readonly delivery?: ChatDelivery | undefined;
  /** Where it was written (ChatMessage.client); none is this app. */
  readonly client?: string | undefined;
  /** The machine it waits on to come back online (ChatMessage.waitingOn): its node may have it, a day on. */
  readonly waitingOn?: string | undefined;
  readonly payerWait?: string | undefined;
}

/**
 * The receipt under one of your messages. A sent message says nothing unless it is your latest: then how it reached
 * the lead. Trouble and a message that stopped the lead's step always show; a lead that can't take it yet is the bot's
 * to say, in the reply's place (WakeRow.tsx). Written elsewhere than the app, it says where.
 */
export function receiptFor(m: Sendable, latest: boolean): Receipt | undefined {
  const r = receiptOf(m, latest);
  if (m.client === undefined || m.client === "app") return r;
  const from = `from ${m.client}`;
  return r === undefined ? { kind: "quiet", line: from } : { ...r, line: `${r.line} · ${from}` };
}

function receiptOf(m: Sendable, latest: boolean): Receipt | undefined {
  switch (m.state) {
    case "pending":
      return { kind: "quiet", line: "sending…" };
    case "queued":
      // Written offline: it goes by itself, under its own id, when the link is back. Until then it can be taken back.
      return { kind: "quiet", line: "queued; sends when the connection is back", acts: ["edit", "dismiss"] };
    case "reconnecting":
      return { kind: "quiet", line: "sending… the connection to the workspace dropped; it sends again once the connection is back" };
    case "unanswered":
      // Safe to send again: the hub keeps one message per id.
      return { kind: "warn", line: "no answer from the workspace yet; it may still have received it", acts: ["resend", "dismiss"] };
    case "failed":
      // Its files didn't finish uploading: Edit puts the words and the files that were up back, to attach the rest.
      if (m.error?.code === UPLOAD_CUT) return { kind: "bad", line: `not sent: ${m.error.message.split(". ")[0]}`, acts: ["edit", "dismiss"] };
      if (m.error?.code === UNSURE) return { kind: "bad", line: `not sent: ${m.error.message}`, acts: ["resend", "edit", "dismiss"] };
      return { kind: "bad", line: "not sent: the workspace refused it", ...(m.error ? { detail: m.error.message } : {}), acts: ["resend", "edit", "dismiss"] };
    case "sent":
    case "streaming":
      if (m.delivery === "now") return { kind: "quiet", line: "delivered; the bot stopped its step to read this" };
      if (!latest) return undefined;
      switch (m.delivery) {
        case "turn":
          return { kind: "quiet", line: "delivered" };
        case "steer":
          return { kind: "quiet", line: "delivered; the bot reads it at its next step" };
        case "queued":
          if (m.payerWait) return { kind: "quiet", line: m.payerWait };
          if (m.waitingOn !== undefined) return { kind: "quiet", line: `sent; it waits for ${m.waitingOn} to come back online` };
          return { kind: "quiet", line: "sent; the bot takes it when it’s free" };
        default:
          return { kind: "quiet", line: "sent" };
      }
  }
}

/**
 * A quiet receipt as a mark beside the bubble instead of a line under it: a faint check while it goes, a check once
 * the hub has it, at once, whether the lead took it or it waits for the lead (the bot in the reply's place says what
 * the lead does with it, WakeRow.tsx). The words go to its tooltip. Trouble, and anything you can act on, keeps its
 * line: undefined then.
 */
export interface ReceiptMark {
  readonly mark: "sending" | "delivered";
  /** The receipt in one word ("Sending", "Received", "Delivered"). */
  readonly word: string;
  /** The receipt's words in full, for the tooltip. */
  readonly words: string;
}

export function receiptMark(m: Sendable, latest: boolean): ReceiptMark | undefined {
  const r = receiptFor(m, latest);
  if (r === undefined || r.kind !== "quiet" || r.acts !== undefined) return undefined;
  const words = r.line.charAt(0).toUpperCase() + r.line.slice(1);
  if (m.state === "pending") return { mark: "sending", word: "Sending", words };
  // A steer is delivered (the lead reads it at its next step); one waiting for the lead to be free is received.
  return { mark: "delivered", word: m.delivery === "queued" ? "Received" : "Delivered", words };
}

/** Why Stop didn't stop the lead and its agents, in one plain sentence; never the hub's own words. */
export function stopFailed(code: string): string {
  switch (code) {
    case "forbidden":
      return "This app isn’t allowed to stop this bot’s work.";
    case "offline":
    case "disconnected":
      return "Not connected to the workspace, so nothing was stopped.";
    case "timeout":
      return "The workspace didn’t answer, so the bot and its agents may still be working. Try Stop again.";
    default:
      return "Couldn’t stop it, it’s still working. Try Stop again.";
  }
}
