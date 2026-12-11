// A message's pictures, as the chat draws them: several side by side fold into one strip (ImageStrip.tsx), the images
// sent with it and a run of the lead's image blocks. What the viewer steps through, once it opens, is stepping.ts's:
// its code loads with the viewer's, so the first chat draws without it. A clip plays where it is and isn't a picture.
// Pure.
import type { ChatItem } from "../../src/data/chat";
import type { Bubble } from "./bubbles";

export interface Shot {
  readonly attachmentId: string;
  readonly caption?: string | undefined;
  /** The file's name, said when there is no caption. */
  readonly name?: string | undefined;
}

const isImage = (b: Bubble | undefined): b is Extract<Bubble, { kind: "block" }> & { readonly block: { readonly kind: "image" } } => b?.kind === "block" && b.block.kind === "image";

export const shotOf = (b: Bubble): Shot | undefined => (isImage(b) ? { attachmentId: b.block.attachmentId, caption: b.block.caption } : undefined);

/** The images sent with a message, in order. */
export const sentShots = (item: Pick<ChatItem, "attachments">): readonly Shot[] => item.attachments.filter((a) => a.mime.startsWith("image/")).map((a) => ({ attachmentId: a.attachmentId, name: a.name }));

/** A strip's box, set before any of its pictures loads (and while its code comes): nothing below it moves as they do. */
export const STRIP_BOX = { width: 480, maxWidth: "100%", height: 128, flex: "none" } as const;

/** A bubble as it shows; the first of a run of image blocks stands for the run, its strip their pictures. */
export interface Line {
  readonly bubble: Bubble;
  strip?: Shot[];
}

/**
 * A message's bubbles as they show: two or more image blocks in a row fold into one strip. `breaks` says a bubble starts
 * a stack of its own (a quote of the person's message above it), which ends a run.
 */
export function foldImages(bubbles: readonly Bubble[], breaks: (key: string) => boolean = () => false): readonly Line[] {
  const out: Line[] = [];
  for (const bubble of bubbles) {
    const last = out.at(-1);
    const shot = shotOf(bubble);
    const first = last && shotOf(last.bubble);
    // Into the strip the bubble before it opened or stands in, unless it starts a stack of its own.
    if (shot && first && !breaks(bubble.key)) (last.strip ??= [first]).push(shot);
    else out.push({ bubble });
  }
  return out;
}

/** The images sent with a message as a strip, where there are two or more of them. */
export const sentStrip = (item: Pick<ChatItem, "attachments">): readonly Shot[] | undefined => {
  const sent = sentShots(item);
  return sent.length > 1 ? sent : undefined;
};
