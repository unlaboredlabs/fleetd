// The disk cache's envelope, which main checks before keeping or handing back the renderer's text (the renderer's
// src/data/cache.ts has the whole shape).
export const HUB_CACHE_VERSION = 1;
/** A cache bigger than this is refused; the renderer drops its least active chats to fit. */
export const HUB_CACHE_MAX_BYTES = 2 * 1024 * 1024;

/**
 * The person's messages waiting to go, in a place of their own (web/unsent.ts), each by its clientRequestId: read and
 * written at once, but for those that had no room there, which the browser's database holds.
 */
export interface UnsentIo {
  /** Every message kept, as `put` was given it. */
  all(): readonly string[];
  /** Those the database holds. */
  rest(): Promise<readonly string[]>;
  /** Whether it is kept: only then may another copy of it go. */
  put(id: string, text: string): boolean | Promise<boolean>;
  delete(id: string): void;
}
