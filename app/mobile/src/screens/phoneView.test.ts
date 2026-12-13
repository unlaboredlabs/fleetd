import { describe, expect, it } from "vitest";
import { zoomAbout } from "../../../desktop/src/shared/crop";
import { clampView, PageTouches, toFrame } from "../screen";
import { orbit, phoneMode, recordingLine, turnFit } from "./phoneView";

describe("phone inspection", () => {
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

  it("leaves room for the near edge in either direction and restores the full display at front", () => {
    expect(turnFit(320, 669, 0, 0)).toEqual(1);
    expect(turnFit(320, 669, 55, -11)).toBeCloseTo(turnFit(320, 669, -55, 11));
    expect(turnFit(320, 669, 55, -11)).toBeLessThan(0.82);
    expect(turnFit(669, 320, 55, -11)).toBeLessThan(turnFit(320, 669, 55, -11));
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
