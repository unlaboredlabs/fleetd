// Which messages of a chat enter with motion as they come in, shared by the desktop and the phone.
import type { ChatItem } from "../renderer/src/data/chat";

/**
 * A message's row, the same from your send to the hub's copy of it: by the clientRequestId it went under, else its
 * id. Under a new key the row would mount again, and the list measure it again from a guess: a jump as it confirms.
 */
export const rowKeyOf = (item: ChatItem): string => item.clientRequestId ?? item.id;

/** How long after it came in a message still enters as its row mounts: its motion and the stagger, with room. */
export const ENTER_MS = 1000;

/** A message that came in while the chat was open: it enters once, `step` places after the others that came with it. */
export interface Arrival {
  /** When it came in (epoch ms). A bubble mounted much later (scrolled back to) shows still. */
  readonly at: number;
  readonly step: number;
}

/**
 * Which messages enter with motion, carried from one chat update to the next. Only what arrives while the chat is
 * open and current does: a lead reply, your send, a streamed reply as the lead starts writing (once: its text then
 * takes the dots' place without entering again, and the list glides to make room for it). What the chat opened
 * with, older pages loading above, and what a held chat (a drop, a reconnect not yet read back) and the page that
 * replaces it bring all show still.
 */
export interface Arrivals {
  readonly items: readonly ChatItem[];
  readonly live: boolean;
  /** Every message shown so far, by row key (rowKeyOf), and by `key~` while it streamed. */
  readonly known: ReadonlySet<string>;
  /** The newest hub seq shown so far: an unknown message older than it is from an older page. */
  readonly newest: number;
  /** By row key. */
  readonly entering: ReadonlyMap<string, Arrival>;
}

/** A message streaming is a different shape from the one it ends as: the typing dots, then its bubbles. */
const phaseKey = (i: ChatItem): string => (i.state === "streaming" ? `${rowKeyOf(i)}~` : rowKeyOf(i));
const enters = (i: ChatItem): boolean => i.kind !== "event" && i.message?.history === undefined;

export function arrivalsOf(prev: Arrivals | undefined, items: readonly ChatItem[], live: boolean, nowMs: number): Arrivals {
  // O(1) fast path for streaming deltas on an already-known tail message when no entrance animations are active.
  if (prev !== undefined && prev.live === live && prev.entering.size === 0 && items.length === prev.items.length && items.length > 0) {
    const tail = items[items.length - 1];
    const prevTail = prev.items[prev.items.length - 1];
    if (tail !== undefined && prevTail !== undefined && items[0] === prev.items[0] && tail.id === prevTail.id && prev.known.has(phaseKey(tail))) {
      return { ...prev, items };
    }
  }
  const known = new Set(prev?.known);
  const entering = new Map([...(prev?.entering ?? [])].filter(([, a]) => nowMs - a.at < ENTER_MS));
  // Only while it was current before and still is: the first view, a held one and the page after it come in still.
  const still = prev === undefined || !prev.live || !live;
  let newest = prev?.newest ?? -Infinity;
  let step = 0;
  for (const i of items) {
    // Your send, once the hub echoes it, is the bubble already shown: the same key.
    const key = phaseKey(i);
    const seq = i.message?.seq;
    const newer = seq === undefined || seq > (prev?.newest ?? -Infinity);
    // Its dots entered: written, it is the same message, growing.
    const written = key !== `${rowKeyOf(i)}~` && known.has(`${rowKeyOf(i)}~`);
    if (!still && !known.has(key) && !written && newer && enters(i)) entering.set(rowKeyOf(i), { at: nowMs, step: step++ });
    known.add(key);
    if (seq !== undefined && seq > newest) newest = seq;
  }
  return { items, live, known, newest, entering };
}
