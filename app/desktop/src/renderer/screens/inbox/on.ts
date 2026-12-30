// The inbox, an experiment a person switches on in Settings, General: a button with a number beside the bot's name, and
// what waits for them in place of the bots, answered one after the other. This much is always loaded: whether it is on,
// what of it is open, and the way to its code (InboxPanel.tsx). Switched off nothing of that is asked for or loaded.
import { useEffect, type ComponentProps } from "react";
import { createStore, useStore } from "zustand";
import type { AttachmentRef } from "../../../shared/contracts";
import type { ChatItem } from "../../src/data/chat";
import type { DataLayer } from "../../src/data/queries";
import { useData, useDataLayer, useReadOf, useToolQuery } from "../../src/data/react";
import { preloadable, type FrameTitle } from "../../ui";
import { ahead } from "../shell/ahead";
import type { Inbox } from "./inbox";

const NONE = {} as const;

const saved = ahead({
  send: async (layer, on: boolean) => {
    const out = await layer.call("inbox_set", { on });
    return out.ok ? undefined : out.error.message;
  },
  read: "hub_info",
  list: (answer) => answer.inbox === true,
  refused: "Couldn’t switch the inbox",
});

/** Whether this hub has an inbox at all: an older one hides the switch. Unknown until it said what it can do. */
export const useInboxServed = (): boolean => useData((s) => s.features.includes("inbox"));

/** Whether this person has it on: their change still on its way, else the hub's word. */
export const useInboxOn = (): boolean => {
  const layer = useDataLayer();
  const served = useInboxServed();
  const info = useToolQuery("hub_info", NONE, { enabled: served }).data;
  const want = saved.useAhead(layer, useReadOf("hub_info", NONE));
  const on = served && (want ?? info?.inbox === true);
  useEffect(() => {
    if (on) InboxTray.preload().catch(() => undefined);
  }, [on]);
  return on;
};

export const switchInbox = (layer: DataLayer, on: boolean): Promise<void> => saved.change(layer, () => on);

const KEPT = "fleetd.inbox.v1";
export const keptUnder = (layer: DataLayer, key: string, me: string): string => `${KEPT}:${layer.hub}:${key}:${me}:`;

/** Retry work left by the last session even if this session opens on another bot. */
export function useResumeInbox(): void {
  const layer = useDataLayer();
  const me = useData((s) => s.fresh && s.features.includes("inbox") ? s.me : undefined);
  useEffect(() => {
    if (me === undefined) return;
    let pending: string[];
    try {
      pending = Object.keys(window.localStorage).filter((key) => key.startsWith(`${KEPT}:${layer.hub}:`));
    } catch {
      return;
    }
    if (pending.length === 0) return;
    let cancelled = false;
    void kit().then(({ inboxOf }) => {
      const state = layer.store.getState();
      if (cancelled || state.me !== me) return;
      for (const [key, { machineId, projectId }] of Object.entries(state.projects)) {
        if (pending.some((k) => k.startsWith(keptUnder(layer, key, me)))) inboxOf(layer, key, { machineId, projectId }).restore();
      }
    });
    return () => {
      cancelled = true;
    };
  }, [layer, me]);
}

/** Where the chat's box writes while something of the inbox is open: words of its own, and what sending does with them. */
export interface ComposerAim {
  /** The words are kept apart from the chat's, per question. */
  readonly draftKey: string;
  /** What a message about it quotes as its first line. */
  readonly quote: string;
  readonly followUpId: () => string;
  /** What takes `text` as the answer; undefined: it goes to the chat as a message, `quote` above it. */
  readonly answers: (text: string) => ((said: { readonly text: string; readonly files: Files }) => void) | "closed" | undefined;
}
/** Files of an answer, or their upload: "left" and undefined when it came to nothing and the words are back in the box. */
export type Files = readonly AttachmentRef[] | Promise<readonly AttachmentRef[] | "left" | undefined>;

export interface InboxView {
  /** Whose chat: the hub and the bot. */
  readonly inbox: Inbox;
  /** Going through what waits: the list is in place of the bots, and the next one opens by itself. Else one job alone. */
  readonly run: boolean;
  /** On a phone the list has a page of its own. */
  readonly list: boolean;
  /** What is open. */
  readonly id: string;
  /** The chat's title meanwhile: the job's name, else the bot's stands, and the way back. */
  readonly head: Pick<ComponentProps<typeof FrameTitle>, "title" | "lead" | "press">;
  readonly aim: ComposerAim;
}

/** What of the inbox is open in this window. */
export const inboxView = createStore<{ readonly view: InboxView | undefined }>(() => ({ view: undefined }));

/** What is open of `key`'s bot on this hub. */
export const useInboxView = (key: string): InboxView | undefined => {
  const layer = useDataLayer();
  return useStore(inboxView, (s) => (s.view?.inbox.layer === layer && s.view.inbox.key === key ? s.view : undefined));
};

/** What is open on `hub`, whichever bot's. */
export const useInboxRun = (hub: string | undefined): InboxView | undefined => useStore(inboxView, (s) => (s.view?.run === true && s.view.inbox.layer.hub === hub ? s.view : undefined));

/** The chat's messages without the answers given in the inbox: those are in their question. */
export const withoutReplies = (items: readonly ChatItem[]): readonly ChatItem[] => {
  if (!items.some((i) => i.message?.inbox === true)) return items;
  const ids = new Set(items.map((i) => i.id));
  return items.filter((i) => i.message?.inbox !== true || i.message.replyTo === undefined || !ids.has(i.message.replyTo.messageId));
};

const kit = () => import("./InboxPanel");
/** One chunk: the first of them brings the others. */
export const InboxTray = preloadable(() => kit().then((m) => m.Tray));
export const InboxList = preloadable(() => kit().then((m) => m.List));
export const InboxItem = preloadable(() => kit().then((m) => m.ItemView));
export const InboxAsk = preloadable(() => kit().then((m) => m.Asked));
