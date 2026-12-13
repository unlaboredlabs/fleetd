import { describe, expect, it } from "vitest";
import { moveOf } from "../../../desktop/src/renderer/screens/sessions/turn";
import { zoomAbout } from "../../../desktop/src/shared/crop";
import { clampView, PageTouches, toFrame } from "../screen";
import { orbit, phoneMode, recordingLine, showEndInMenu, stageFrame, turnScale, turnTransform } from "./phoneView";

describe("phone inspection", () => {
  it("keeps Flat at the input geometry even partway through a portrait-to-landscape turn", () => {
    const box = { width: 390, height: 650 };
    const frame = { width: 2400, height: 1080 };
    const move = moveOf({ width: 292.5, height: 650 }, { width: 390, height: 175.5 }, -90);
    if (move?.kind !== "turn") throw new Error("Expected a quarter turn");
    const halfway = (1 + move.scale) / 2;
    expect(turnTransform(false, move.degrees / 2, halfway, halfway)).toEqual([{ rotate: "45deg" }, { scaleX: halfway }, { scaleY: halfway }]);
    expect(turnTransform(true, move.degrees / 2, halfway, halfway)).toEqual([]);
    expect(toFrame({ x: 325, y: 325 }, box, frame, { zoom: 1, x: 0, y: 0 })).toEqual({ x: 2000, y: 540 });
  });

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

  it("reloads the same inner picture after visiting the cover without interrupting an in-flight load", () => {
    const frame = { sessionId: "duo", control: "agent", width: 200, height: 150, seq: 1, jpegB64: "inner" } as const;
    const inner = stageFrame({ top: "a" }, frame, 1);
    const cover = stageFrame({ ...inner, top: "b", loading: false }, { ...frame, seq: 2, jpegB64: "cover" }, 1);
    const back = stageFrame({ ...cover, top: "a", loading: false }, { ...frame, seq: 3 }, 1);
    expect(back.b?.key).not.toBe(inner.b?.key);
    expect(back.a).toBe(cover.a);
    expect(stageFrame(back, { ...frame, seq: 4 }, 1).b?.key).toBe(back.b?.key);
    expect(stageFrame(back, { ...frame, seq: 5, jpegB64: "changed" }, 1).b?.key).toBe(back.b?.key);
  });

  it("keeps End Screen in the owner's menu without a loaded frame, separate from driving", () => {
    const driving = phoneMode("human", false, false) === "drive";
    expect(showEndInMenu(true, true, driving)).toBe(true);
    expect(showEndInMenu(false, true, driving)).toBe(false);
    expect(showEndInMenu(true, false, driving)).toBe(false);
    expect(showEndInMenu(true, true, true)).toBe(false);
  });

  it("keeps both directions of the Duo quarter turn within the viewport, without shrinking at rest", () => {
    for (const box of [{ width: 312, height: 451 }, { width: 394, height: 669 }, { width: 650, height: 350 }]) {
      for (const direction of [-1, 1]) {
        const aspect = direction === 1 ? 0.71 : 1 / 0.71;
        const width = Math.min(box.width, box.height * aspect);
        const device = { width, height: width / aspect };
        const start = Math.min(box.width / device.height, box.height / device.width);
        expect(turnScale(box, device, 0, 1)).toBeCloseTo(1);
        for (let angle = -2; angle <= 90; angle++) {
          const scale = 1 + (start - 1) * angle / 90;
          const fit = turnScale(box, device, direction * angle, scale);
          const sine = Math.abs(Math.sin(angle * Math.PI / 180));
          const cosine = Math.abs(Math.cos(angle * Math.PI / 180));
          expect((width * cosine + device.height * sine) * fit).toBeLessThanOrEqual(box.width + 0.001);
          expect((width * sine + device.height * cosine) * fit).toBeLessThanOrEqual(box.height + 0.001);
          expect(fit).toBeGreaterThan(0);
          expect(fit).toBeLessThanOrEqual(scale);
        }
      }
    }
  });

  it("keeps the same content under the fingertip when pinching inside a bezel", () => {
    const box = { width: 400, height: 700 };
    const frame = { width: 1200, height: 2600 };
    const fit = 0.25;
    const focus = { x: 265, y: 180 };
    const zoomed = clampView(box, frame, {
      zoom: 2,
      x: zoomAbout(0, focus.x - box.width / 2, 1, 2),
      y: zoomAbout(0, focus.y - box.height / 2, 1, 2),
    }, fit);
    expect(toFrame(focus, box, frame, zoomed, fit)).toEqual(toFrame(focus, box, frame, { zoom: 1, x: 0, y: 0 }, fit));
    expect(clampView(box, frame, { zoom: 2, x: 500, y: -500 }, fit)).toEqual({ zoom: 2, x: 100, y: -300 });
  });

  it("continues a turn from the previous angle and stops before the back", () => {
    const first = orbit(0, 0, 100, 50);
    expect(first).toEqual({ yaw: 45, pitch: -16 });
    expect(orbit(first.yaw, first.pitch, 100, 100)).toEqual({ yaw: 65, pitch: -32 });
    expect(orbit(0, 0, -500, -500)).toEqual({ yaw: -65, pitch: 32 });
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

it("only directs viewers to desktop or web when a video exists", () => {
  expect(recordingLine({ state: "recorded", files: [{ file: "video_mp4", bytes: 42 }] })).toContain("desktop or web");
  expect(recordingLine({ state: "recorded", files: [{ file: "actions", bytes: 12 }] })).toBe("No video recording");
  expect(recordingLine({ state: "expired" })).toBe("Recording expired");
  expect(recordingLine({ state: "uploading" })).toBe("Saving recording…");
  expect(recordingLine({ state: "lost" })).toBe("Recording unavailable");
});
