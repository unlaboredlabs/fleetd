// @vitest-environment happy-dom
import { act, useRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useDeviceGestures, type FrameInput } from "./deviceGestures";
import { DeviceStage, type Place } from "./DeviceStage";
import { bodyOf } from "./deviceModel";
import type { Stage } from "./scene";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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

function setup(flatOnly = false) {
  const host = document.createElement("div");
  if (flatOnly) document.body.append(host);
  const root = createRoot(host);
  const control = (on: boolean) => act(() => root.render(<View control={on} flatOnly={flatOnly} />));
  control(true);
  const box = host.firstElementChild as HTMLDivElement;
  box.getBoundingClientRect = () => new DOMRect(0, 0, 200, 400);
  box.setPointerCapture = vi.fn();
  const pointer = (kind: string, x: number, id = 1, type = "mouse") => {
    box.dispatchEvent(new PointerEvent(`pointer${kind}`, { bubbles: true, clientX: x, clientY: 100, pointerId: id, pointerType: type }));
  };
  const inspect = () => act(() => host.querySelector("button")?.click());
  const close = () => act(() => {
    root.unmount();
    host.remove();
  });
  return { control, box, pointer, inspect, close };
}

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("phone inspection", () => {
  it("measures the new dock layout before fitting a landscape pose", async () => {
    const host = document.createElement("div");
    const root = createRoot(host);
    const body = bodyOf("ios", "iPhone 17", undefined);
    if (body === undefined) throw new Error("Missing phone");
    const render = (roll: 0 | 90) => act(() => root.render(
      <DeviceStage body={body} pose={{ ...pose, roll }} surface={undefined} flatOnly={false} screen={() => null} rail={() => null} input={undefined} placeRef={place} label="Phone" />,
    ));
    render(0);
    await act(() => vi.dynamicImportSettled());
    const holder = host.querySelector("canvas")?.parentElement;
    if (!holder) throw new Error("Missing stage");
    Object.defineProperties(holder, { clientWidth: { value: 463 }, clientHeight: { value: 314 } });
    resize.mockClear();
    fit.mockClear();
    render(90);
    expect(resize).toHaveBeenCalledWith(463, 314);
    expect(resize).toHaveBeenCalledBefore(fit);
    act(() => root.unmount());
  });

  it("keeps an outside drag local even when it crosses the screen, and releases a captured press at its last hit", () => {
    const { pointer, close } = setup();
    pointer("down", 5);
    pointer("move", 100);
    pointer("up", 110);
    expect(stage.turnBy).toHaveBeenCalledWith(95, 0);
    expect(input.onPointerDown).not.toHaveBeenCalled();
    expect(input.onPointerUp).not.toHaveBeenCalled();
    pointer("down", 50);
    pointer("move", 70);
    pointer("up", 5);
    expect(input.onPointerDown).toHaveBeenCalledOnce();
    expect(input.onPointerUp).toHaveBeenCalledOnce();
    expect(place.current?.(5, 100)).toEqual({ x: 0.35, y: 0.25 });
    close();
  });

  it("sends neither taps nor keys while inspecting, and never forwards a stale release after handback", () => {
    const { box, pointer, inspect, control, close } = setup();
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
    close();
  });

  it("reserves trackpad pinch for anchored zoom and forwards ordinary scrolling only in control", () => {
    const { box, inspect, close } = setup();
    const scroll = (ctrlKey: boolean) => box.dispatchEvent(Object.assign(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -10 }), { ctrlKey, clientX: 75, clientY: 100 }));
    expect(scroll(true)).toBe(false);
    expect(stage.zoomBy).toHaveBeenCalledWith(Math.exp(0.1), 75, 100);
    scroll(false);
    inspect();
    scroll(false);
    expect(stage.zoomBy).toHaveBeenCalledTimes(2);
    expect(input.onWheel).toHaveBeenCalledOnce();
    close();
  });

  it("keeps tab, history navigation and unmatched key releases on this computer", () => {
    const { box, close } = setup();
    for (const key of ["Tab", "BrowserBack", "ArrowLeft", "a"]) {
      box.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key, code: key, altKey: key === "ArrowLeft" }));
      box.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, key, code: key }));
    }
    box.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, key: "Enter", code: "Enter" }));
    expect(input.onKeyDown).toHaveBeenCalledOnce();
    expect(input.onKeyUp).toHaveBeenCalledOnce();
    close();
  });

  it("delivers a stationary touch long before its release, only once", () => {
    vi.useFakeTimers();
    const { pointer, close } = setup();
    pointer("down", 50, 1, "touch");
    vi.advanceTimersByTime(100);
    expect(input.onPointerDown).toHaveBeenCalledOnce();
    expect(input.onPointerUp).not.toHaveBeenCalled();
    vi.advanceTimersByTime(800);
    pointer("up", 50, 1, "touch");
    expect(input.onPointerDown).toHaveBeenCalledOnce();
    expect(input.onPointerUp).toHaveBeenCalledOnce();
    close();
  });

  it("releases a forwarded drag on Inspect but drops pending touches on Inspect, handback or close", () => {
    vi.useFakeTimers();
    const { pointer, inspect, control, close } = setup();
    pointer("down", 50);
    pointer("move", 80);
    inspect();
    expect(input.onPointerUp).toHaveBeenCalledOnce();
    pointer("up", 90);
    inspect();
    pointer("down", 50, 2, "touch");
    inspect();
    inspect();
    pointer("down", 50, 3, "touch");
    control(false);
    control(true);
    pointer("down", 50, 4, "touch");
    close();
    vi.advanceTimersByTime(900);
    expect(input.onPointerDown).toHaveBeenCalledOnce();
    expect(input.onPointerUp).toHaveBeenCalledOnce();
  });

  it("maps the rotating flat display back to its pixels and ignores empty corners", () => {
    const { box, pointer, close } = setup(true);
    const frame = box.firstElementChild as HTMLDivElement;
    const display = frame.firstElementChild as HTMLDivElement;
    display.style.width = "200px";
    display.style.height = "100px";
    frame.style.transform = "matrix(0, 2, -2, 0, 10, 5)";
    display.getBoundingClientRect = () => new DOMRect(10, -200, 200, 400);
    pointer("down", 110, 1, "touch");
    expect(place.current?.(110, 100)).toEqual({ x: 0.75, y: 0.5 });
    frame.style.transform = "matrix(1, 1, -1, 1, 0, 0)";
    display.getBoundingClientRect = () => new DOMRect(-40, -130, 300, 300);
    pointer("up", 110, 1, "touch");
    expect(place.current?.(110, 100)).toEqual({ x: 0.75, y: 0.5 });
    pointer("down", 5);
    pointer("up", 5);
    expect(input.onPointerDown).toHaveBeenCalledOnce();
    expect(input.onPointerUp).toHaveBeenCalledOnce();
    pointer("down", 110);
    pointer("move", 130);
    pointer("up", 150);
    expect(place.current?.(150, 100)).toEqual({ x: 0.8, y: 0.7 });
    close();
  });

  it("distinguishes a tap from an interrupted touch or a pinch without a stray remote press", () => {
    vi.useFakeTimers();
    const { pointer, close } = setup();
    pointer("down", 50, 1, "touch");
    pointer("cancel", 50, 1, "touch");
    pointer("down", 50, 2, "touch");
    pointer("down", 150, 3, "touch");
    vi.advanceTimersByTime(100);
    pointer("move", 180, 3, "touch");
    pointer("up", 50, 2, "touch");
    pointer("up", 180, 3, "touch");
    expect(stage.zoomBy).toHaveBeenCalledWith(1.3, 100, 100);
    expect(input.onPointerDown).not.toHaveBeenCalled();
    pointer("down", 50, 4, "touch");
    pointer("up", 50, 4, "touch");
    vi.advanceTimersByTime(100);
    expect(input.onPointerDown).toHaveBeenCalledOnce();
    expect(input.onPointerUp).toHaveBeenCalledOnce();
    pointer("down", 50, 5, "touch");
    pointer("move", 60, 5, "touch");
    vi.advanceTimersByTime(100);
    pointer("up", 60, 5, "touch");
    expect(input.onPointerDown).toHaveBeenCalledTimes(2);
    expect(input.onPointerUp).toHaveBeenCalledTimes(2);
    close();
  });
});
