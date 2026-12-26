// @vitest-environment happy-dom
import { act, useRef } from "react";
import { describe, expect, it, vi } from "vitest";
import { domRoot } from "../dom.test-util";
import { useDeviceGestures, type FrameInput } from "./deviceGestures";
import { type Place } from "./DeviceStage";
import type { Stage } from "./scene";


const pose = { panel: "screen", hinge: 180, roll: 0, laptop: false } as const;
const place = { current: null as Place | null };
const input = {
  onPointerDown: vi.fn(), onPointerMove: vi.fn(), onPointerUp: vi.fn(), onWheel: vi.fn(),
  onKeyDown: vi.fn(), onKeyUp: vi.fn(), onPaste: vi.fn(), onContextMenu: vi.fn(),
} satisfies NonNullable<FrameInput>;
const stage = {
  pick: (x: number, y: number) => x < 0.1 ? null : { x, y },
  turnBy: vi.fn(), panBy: vi.fn(), zoomBy: vi.fn(), face: vi.fn(),
};

const resize = vi.fn();
const fit = vi.fn();
vi.mock("./webgl", () => ({ webgl: () => "gpu" }));
vi.mock("./scene", () => ({
  createStage: () => ({ resize, set: fit, software: () => false, picture: vi.fn(), dispose: vi.fn() }),
}));

function View({ control, flatOnly }: { control: boolean; flatOnly: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const flat = useRef<HTMLDivElement>(null);
  const { handlers, toggleInspect } = useDeviceGestures(box, flat, flatOnly ? null : stage as unknown as Stage, control ? input : undefined, place, pose);
  return <><div ref={box} {...handlers}><div ref={flat}><div /></div></div><button onClick={toggleInspect}>Inspect</button></>;
}

const dom = domRoot({
  after: () => {
    vi.useRealTimers();
    vi.clearAllMocks();
  },
});

function setup(flatOnly = false) {
  const control = (on: boolean) => act(() => dom.root.render(<View control={on} flatOnly={flatOnly} />));
  control(true);
  const box = dom.host.firstElementChild as HTMLDivElement;
  box.getBoundingClientRect = () => new DOMRect(0, 0, 200, 400);
  box.setPointerCapture = vi.fn();
  const pointer = (kind: string, x: number, id = 1, type = "mouse") => {
    box.dispatchEvent(new PointerEvent(`pointer${kind}`, { bubbles: true, clientX: x, clientY: 100, pointerId: id, pointerType: type }));
  };
  const inspect = () => act(() => dom.host.querySelector("button")?.click());
  return { control, box, pointer, inspect };
}

describe("phone inspection", () => {

  it("sends neither taps nor keys while inspecting, and never forwards a stale release after handback", () => {
    const { box, pointer, inspect, control } = setup();
    inspect();
    pointer("down", 100);
    pointer("move", 140);
    pointer("up", 140);
    box.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "0" }));
    expect(stage.turnBy).toHaveBeenCalledOnce();
    expect(stage.face).toHaveBeenCalledOnce();
    expect(input.onKeyDown).not.toHaveBeenCalled();
    expect(input.onPointerDown).not.toHaveBeenCalled();
    inspect();
    pointer("down", 100);
    expect(input.onPointerDown).toHaveBeenCalledOnce();
    control(false);
    control(true);
    pointer("up", 120);
    expect(input.onPointerUp).not.toHaveBeenCalled();
  });
});
