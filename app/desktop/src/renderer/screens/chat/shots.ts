// The images the viewer steps through, in the order they show: a message's image blocks, then the images sent with
// it; and the chat's, every message's in turn, so ← and → go on past the message's own. A clip plays where it is and
// isn't one of them. Several pictures side by side in a message fold into one strip (ImageStrip.tsx): the images sent
// with it, and a run of the lead's image blocks; the viewer opened from a strip steps through the strip's alone. Pure.
import type { ChatItem } from "../../src/data/chat";
import { bubblesOf, type Bubble } from "./bubbles";

export interface Shot {
  readonly attachmentId: string;
  readonly caption?: string | undefined;
  /** The file's name, said when there is no caption. */
  readonly name?: string | undefined;
}

const isImage = (b: Bubble | undefined): b is Extract<Bubble, { kind: "block" }> & { readonly block: { readonly kind: "image" } } => b?.kind === "block" && b.block.kind === "image";

const shotOf = (b: Bubble): Shot | undefined => (isImage(b) ? { attachmentId: b.block.attachmentId, caption: b.block.caption } : undefined);

/** The images sent with a message, in order. */
export const sentShots = (item: Pick<ChatItem, "attachments">): readonly Shot[] => item.attachments.filter((a) => a.mime.startsWith("image/")).map((a) => ({ attachmentId: a.attachmentId, name: a.name }));

export function shotsOf(item: ChatItem, bubbles: readonly Bubble[]): readonly Shot[] {
  const out: Shot[] = [];
  for (const b of bubbles) {
    const shot = shotOf(b);
    if (shot !== undefined) out.push(shot);
  }
  return [...out, ...sentShots(item)];
}

/** A strip's box, set before any of its pictures loads (and while its code comes): nothing below it moves as they do. */
export const STRIP_BOX = { width: 480, maxWidth: "100%", height: 128, flex: "none" } as const;

/** A bubble as it shows; the first of a run of image blocks stands for the run, its strip their pictures. */
export interface Line {
  readonly bubble: Bubble;
  /** Its place among the message's bubbles. */
  readonly n: number;
  strip?: Shot[];
}

/**
 * A message's bubbles as they show: two or more image blocks in a row fold into one strip. `breaks` says a bubble starts
 * a stack of its own (a quote of the person's message above it), which ends a run.
 */
export function foldImages(bubbles: readonly Bubble[], breaks: (key: string) => boolean = () => false): readonly Line[] {
  const out: Line[] = [];
  bubbles.forEach((bubble, n) => {
    const last = out.at(-1);
    const shot = shotOf(bubble);
    const first = last && shotOf(last.bubble);
    // Into the strip the bubble before it opened or stands in, unless it starts a stack of its own.
    if (shot && first && !breaks(bubble.key)) last.strip = [...(last.strip ?? [first]), shot];
    else out.push({ bubble, n });
  });
  return out;
}

/** The images sent with a message as a strip, where there are two or more of them. */
export const sentStrip = (item: Pick<ChatItem, "attachments">): readonly Shot[] | undefined => {
  const sent = sentShots(item);
  return sent.length > 1 ? sent : undefined;
};

/** The strips a message shows: its folded image blocks', then the images sent with it. */
export const stripsOf = (lines: readonly Line[], sent: readonly Shot[] | undefined): readonly (readonly Shot[])[] => [
  ...lines.flatMap((l) => (l.strip === undefined ? [] : [l.strip])),
  ...(sent === undefined ? [] : [sent]),
];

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
 * What the viewer steps through: the strip the one open is in, with its count ("2 of 4"); else the chat's pictures when
 * they hold it, else the message's.
 */
export const viewerShots = (chat: readonly Shot[] | undefined, message: readonly Shot[], at: string, strips: readonly (readonly Shot[])[] = []): readonly Shot[] =>
  strips.find((strip) => strip.some((s) => s.attachmentId === at)) ?? (chat?.some((s) => s.attachmentId === at) === true ? chat : message);
