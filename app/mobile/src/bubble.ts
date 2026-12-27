// iMessage's bubble geometry, measured from Messages in the iOS 26 simulator (iPhone 17 Pro, 402 pt wide, 3x shots),
// with Apple's Body leading for a lead's long replies: one place for the thread's words, its pictures and files, and
// the menu's lifted preview, pinned by bubble.test.ts. Points, at the default text size.

export const bubble = {
  /** The words: SF in Apple's Body style, 17 on 22. Messages' tighter 20 crowds multi-paragraph replies with lists. */
  fontSize: 17,
  lineHeight: 22,
  /** Inside the bubble: from its edge to the words, side and top. A one-line bubble is 42 tall. */
  padX: 14,
  padY: 10,
  /** A bubble's corners, on iOS's continuous curve: a one-liner is a capsule. */
  radius: 21,
  /** Between bubbles of one burst, and between bursts (a new sender, or the same after a pause): body to body. */
  gap: 4,
  burstGap: 12,
  /** The thread's side margin, screen edge to bubble edge. */
  margin: 16,
  /** A bubble's widest, as a share of its pane's width: three quarters, so a long reply reads as a column and the
   * other side's edge still shows. */
  maxShare: 0.75,
  /**
   * A picture: as wide as this share of the screen whatever its shape (252.67 pt on a 402 pt screen, landscape or
   * portrait), as tall as its shape makes it, up to `tallest` times its width (a 3:4 portrait, the tallest measured),
   * and at least `lowest` tall, so a panorama doesn't become a sliver (cropped at its sides).
   */
  photo: { share: 0.6285, tallest: 4 / 3, lowest: 110 },
  /** Emoji alone, without a bubble: one is drawn at `one`, two or three at `few`, each with its line's height. */
  jumbo: { one: 72, oneLineHeight: 86, few: 48, fewLineHeight: 57, most: 3 },
} as const;

/**
 * How wide a bubble's words draw, from their paragraphs' line widths: the longest line, rounded up to the screen's
 * pixel (`scale` to a point) so it still fits. Messages sizes a bubble to its longest line, where a Text takes all the
 * width it may.
 */
export const fitWidth = (lines: readonly number[], scale: number): number => Math.max(0, Math.ceil(Math.max(0, ...lines) * scale - 0.01)) / scale;

/**
 * What a bubble's fitted words were measured for: the text size, the room it had (its pane's width) and the words. Any
 * of them changing measures the words again: folding an iPhone Duo closed narrows the room, and words kept at the
 * width they fit unfolded ran out past their narrower bubble.
 */
export const fitKey = (fontScale: number, room: number, text: string): string => `${String(fontScale)}:${String(room)}:${text}`;

/** The widest a bubble draws on a screen `width` points wide. */
export const bubbleMax = (width: number): number => Math.round(width * bubble.maxShare);

/**
 * The widest a bubble's words draw on a screen `width` points wide: inside its widest bubble. Fitted words never draw
 * wider, whatever their lines measured: words measured an instant before the Duo folded closed, at the open panel's
 * width, ran out past the narrower bubble.
 */
export const wordsMax = (width: number): number => bubbleMax(width) - 2 * bubble.padX;

/**
 * The least width the thread's rows lay out in, in a pane `room` points wide: all of it, as at rest. While a window
 * changes size, the app knows the new width before iOS has given the screen its new size, so the first layout after it
 * is in the old one (12 points for the words, beside another app on the iPhone Duo). Words measured in that were kept
 * for the new width, one letter to a line. A whole point, so rounding never makes the rows wider than the pane.
 */
export const threadLeast = (room: number): number => Math.floor(room);

/** A picture's size on a screen `screen` points wide, from its width over its height. */
export const photoSize = (screen: number, aspect: number): { width: number; height: number } => {
  const width = Math.round(screen * bubble.photo.share * 3) / 3;
  const height = Math.min(Math.max(width / aspect, bubble.photo.lowest), width * bubble.photo.tallest);
  return { width, height: Math.round(height * 3) / 3 };
};

// One emoji as Messages draws it big: a flag (first, as each of its letters is a pictograph too), a keycap, or a
// pictograph shown as emoji, by default or asked for with VS16 (not ©, ™ or a bare ❤, which iOS draws as text), with
// its skin tone, its joined ones and a subdivision flag's tags.
const emoji = /(?:\p{Regional_Indicator}{2}|(?:\p{Emoji_Presentation}|\p{Extended_Pictographic}\u{FE0F})\p{Emoji_Modifier}?(?:\u{200D}(?:\p{Emoji_Presentation}|\p{Extended_Pictographic}\u{FE0F}?)\p{Emoji_Modifier}?)*(?:[\u{E0020}-\u{E007E}]+\u{E007F})?|[0-9#*]\u{FE0F}?\u{20E3})/gu;

/** How many emoji `text` is, when it's emoji alone (spaces aside) and few enough to draw big; otherwise 0. */
export const jumbo = (text: string): number => {
  const bare = text.replace(/\s/g, "");
  if (bare === "") return 0;
  const found = bare.match(emoji) ?? [];
  if (found.join("") !== bare) return 0;
  return found.length <= bubble.jumbo.most ? found.length : 0;
};
