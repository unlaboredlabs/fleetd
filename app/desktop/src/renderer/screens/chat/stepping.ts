// What the viewer steps through, in the order the pictures show: a message's image blocks, then the images sent with
// it; and the chat's, every message's in turn, so ← and → go on past the message's own; a strip's alone when it opened
// from one. Read as the viewer opens, so it loads with the viewer's code (ImageViewer.tsx). Pure.
import type { ChatItem } from "../../src/data/chat";
import { bubblesOf, type Bubble } from "./bubbles";
import { sentShots, shotOf, type Shot } from "./shots";

export function shotsOf(item: ChatItem, bubbles: readonly Bubble[]): readonly Shot[] {
  const out: Shot[] = [];
  for (const b of bubbles) {
    const shot = shotOf(b);
    if (shot !== undefined) out.push(shot);
  }
  out.push(...sentShots(item));
  return out;
}

/** Every picture in the chat's loaded messages, oldest first, each once. */
export function chatShots(items: readonly ChatItem[]): readonly Shot[] {
  const seen = new Set<string>();
  const out: Shot[] = [];
  for (const item of items) {
    for (const shot of shotsOf(item, bubblesOf(item))) {
      if (seen.has(shot.attachmentId)) continue;
      seen.add(shot.attachmentId);
      out.push(shot);
    }
  }
  return out;
}

/** The shot `by` places from `at` (-1 the one before, 1 the one after); undefined past either end. */
export const stepShot = (shots: readonly Shot[], at: string, by: -1 | 1): string | undefined => {
  const i = shots.findIndex((s) => s.attachmentId === at);
  return i < 0 ? undefined : shots[i + by]?.attachmentId;
};

/**
 * What the viewer steps through: the strip the one open is in (`strips`, a message's; undefined
 * where a line has none), with its count ("2 of 4"); else the chat's pictures when they hold it, else the message's.
 */
export const viewerShots = (chat: readonly Shot[] | undefined, message: readonly Shot[], at: string, strips: readonly (readonly Shot[] | undefined)[] = []): readonly Shot[] =>
  strips.find((strip) => strip?.some((s) => s.attachmentId === at)) ?? (chat?.some((s) => s.attachmentId === at) === true ? chat : message);
