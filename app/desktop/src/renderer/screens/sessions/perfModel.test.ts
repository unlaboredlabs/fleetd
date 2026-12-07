import { describe, expect, it } from "vitest";
import { FrameCounts } from "./perfModel";

describe("FrameCounts", () => {
  /** A screen that makes 30 a second; `gets` says which frames reach the viewer, each drawn on arrival; a measure on
   * every 30th frame made, carried by the next frame that comes. */
  const run = (gets: (seq: number) => boolean, seconds = 5) => {
    const c = new FrameCounts();
    let pending: { sent: number; seq: number } | undefined;
    for (let seq = 1; seq <= seconds * 30; seq++) {
      if (seq % 30 === 0) pending = { sent: seq, seq };
      if (!gets(seq)) continue;
      const at = seq * (1000 / 30) + 4;
      c.arrived(seq, 1, 1000, at, pending);
      pending = undefined;
      c.drawn(seq);
    }
    return c.second(seconds * 1000 + 20);
  };
  it("never shows more than were made, whatever edge a second falls on", () => {
    for (const offset of [1, 7, 13, 29]) {
      const r = run((q) => q % 31 !== offset);
      expect(r.drawn).toBeLessThanOrEqual(r.made);
      expect(r.arrived).toBeLessThanOrEqual(r.made);
    }
  });
});
