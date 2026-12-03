// What a bubble can do in its chat, handed down the list once rather than through every row: reply to it, answer an
// ask in it or skip its questions, go to the bubble a reply quotes, and say a message you were
// nudged about was seen.
import { createContext, useContext } from "react";
import type { ChatAbout } from "../../../shared/contracts";
import type { ShownMark } from "./shown";
import type { ProjectRef } from "./slots";

export interface ReplyTarget {
  readonly id: string;
  /** The bubble's place in its message (its `parts` index; 0 for a message of one bubble). */
  readonly part: number;
  readonly quote: string;
}

export interface BubbleActions {
  readonly project: ProjectRef;
  /** Sends words to the lead as you (an ask's button). */
  readonly send: (text: string) => void;
  /** Puts the bubble over the box: what you write next answers it. */
  readonly reply: (target: ReplyTarget) => void;
  /** Brings a message into view. */
  readonly show: (id: string) => void;
  /** Where a waiting Show last went, marked while it fades. */
  readonly shown?: ShownMark | undefined;
  /** The messages to look at (nudges) still waiting, by id. */
  readonly lookAt?: ReadonlySet<string> | undefined;
  /** One of them has been seen (looked.ts). */
  readonly seen?: ((id: string) => void) | undefined;
  /** The project's chat is tagged (its trial is on): its tags and lens (lens/tags.ts). */
  readonly tags?: TagActions | undefined;
  /** The chat's pins, the same for everyone in it: which messages are pinned, and Pin / Unpin. Absent on a hub without them. */
  readonly pins?: { readonly pinned: ReadonlySet<string>; readonly set: (messageId: string, pinned: boolean) => void } | undefined;
}

export interface TagActions {
  /** Two or more orders are open: the tags name them. */
  readonly named: boolean;
  /** The order a lens shows, by id. */
  readonly lens?: string | undefined;
  /** The project's open orders, oldest first: what About… moves a message to. */
  readonly open: readonly ChatAbout[];
  /** Opens a lens on an order, from a tag on message `from`: closed, the chat goes back to that message. */
  readonly look: (about: ChatAbout, from: string) => void;
  /** Moves a message to an open order, or to none (About…). */
  readonly retag: (messageId: string, workstreamId: string | undefined) => void;
}

export const BubbleActionsContext = createContext<BubbleActions | undefined>(undefined);

export const useBubbleActions = (): BubbleActions | undefined => useContext(BubbleActionsContext);

/**
 * The project a block is drawn for outside a chat (an agent's report on its page), where no bubble actions are: its
 * files and pictures read from that project. In a chat, the chat's own project.
 */
export const BlockProjectContext = createContext<ProjectRef | undefined>(undefined);

export const useBlockProject = (): ProjectRef | undefined => {
  const own = useContext(BlockProjectContext);
  const chat = useBubbleActions()?.project;
  return own ?? chat;
};
