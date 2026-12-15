import { describe, expect, it } from "vitest";
import { PageTouches } from "../screen";
import { phoneMode, stageFrame } from "./phoneView";

describe("phone inspection", () => {
  it("reloads an identical JPEG after repeated watches and retries without remounting the visible image", () => {
    const frame = { sessionId: "still", control: "agent", width: 100, height: 200, seq: 1, jpegB64: "same" } as const;
    const first = stageFrame({ top: "a" }, frame, 1);
    const second = stageFrame({ ...first, top: "b" }, frame, 2);
    const third = stageFrame({ ...second, top: "a" }, frame, 3);
    expect(second.b).toBe(first.b);
    expect(third.a).toBe(second.a);
    expect(third.b?.key).not.toBe(first.b?.key);
    expect(stageFrame(third, frame, 3).b?.key).toBe(third.b?.key);
    expect(stageFrame(third, frame, 4).b?.key).not.toBe(third.b?.key);
  });

  it("does not turn a watch, inspect, stale frame, pinch, or interrupted touch into input", () => {
    const sent: string[] = [];
    let mode = phoneMode("agent", true, false);
    const touches = new PageTouches({
      yours: () => mode === "drive",
      where: (x, y) => ({ at: { x, y }, frame: { x, y }, t: 0 }),
      scale: () => 1,
      send: (input) => { if (input.kind === "mouse") sent.push(input.action); },
    });
    for (const local of [phoneMode("agent", true, false), phoneMode("human", true, true), phoneMode("human", false, false), phoneMode("handing_back", true, false)]) {
      mode = local;
      touches.down(20, 20);
      mode = phoneMode("human", true, false);
      touches.move(100, 20, 1);
      touches.up(100, 20);
    }
    touches.down(20, 20);
    touches.pinch();
    touches.up(20, 20);
    touches.down(20, 20);
    touches.release();
    touches.up(20, 20);
    expect(sent).toEqual([]);
    touches.down(20, 20);
    touches.up(20, 20);
    expect(sent).toEqual(["moved", "pressed", "released"]);
  });
});
