import { useLayoutEffect, useRef, useState, type HTMLAttributes, type PointerEvent, type RefObject } from "react";
import type { Pose } from "./deviceModel";
import type { Place } from "./DeviceStage";
import type { useFrameInput } from "./live";
import { FIT, magnify, pan, type Inspection } from "./inspection";
import type { Stage } from "./scene";

export type FrameInput = ReturnType<typeof useFrameInput>;
type Point = { x: number; y: number };
type Press = PointerEvent<HTMLDivElement>;
type Drag = { id: number; start: Point; moved?: boolean } & (
  | { kind: "device"; press: Press; pending?: number }
  | { kind: "pan" | "turn" }
);
const PINCH_WINDOW_MS = 80;

const arrows: Readonly<Record<string, readonly [number, number]>> = {
  ArrowUp: [0, -32], ArrowDown: [0, 32], ArrowLeft: [-32, 0], ArrowRight: [32, 0],
};

export function useDeviceGestures(
  boxRef: RefObject<HTMLDivElement | null>,
  flatRef: RefObject<HTMLDivElement | null>,
  stage: Stage | null,
  input: FrameInput,
  placeRef: RefObject<Place | null>,
  pose: Pose,
) {
  const [inspect, setInspect] = useState(false);
  const remote = inspect ? undefined : input;
  const drag = useRef<Drag | null>(null);
  const fingers = useRef(new Map<number, Point>());
  const keys = useRef(new Set<string>());
  const view = useRef(FIT);
  const takes = input !== undefined;
  if (!takes && inspect) setInspect(false);
  useLayoutEffect(() => {
    const element = boxRef.current;
    if (element === null) return undefined;
    const stop = (event: WheelEvent) => event.preventDefault();
    element.addEventListener("wheel", stop, { passive: false });
    return () => element.removeEventListener("wheel", stop);
  }, [boxRef]);
  useLayoutEffect(() => {
    const element = boxRef.current;
    if (!takes || element === null) return;
    if (!inspect) element.dataset.autofocus = "";
    element.focus({ preventScroll: true });
  }, [boxRef, takes, inspect]);
  useLayoutEffect(() => () => {
    if (drag.current?.kind === "device") window.clearTimeout(drag.current.pending);
    drag.current = null;
    fingers.current.clear();
    keys.current.clear();
    placeRef.current = null;
  }, [takes, inspect, placeRef]);
  useLayoutEffect(() => {
    view.current = FIT;
    if (flatRef.current !== null) flatRef.current.style.transform = "";
  }, [flatRef, pose, stage]);

  const transform = (next: Inspection) => {
    view.current = next;
    if (flatRef.current !== null) flatRef.current.style.transform = next === FIT ? "" : `translate(${String(next.x * 100)}%, ${String(next.y * 100)}%) scale(${String(next.zoom)})`;
  };
  const face = () => {
    stage?.face();
    transform(FIT);
  };
  const zoomBy = (factor: number, x?: number, y?: number) => {
    const rect = boxRef.current?.getBoundingClientRect();
    const frame = flatRef.current;
    if (rect === undefined || frame === null) return;
    const centreX = rect.left + rect.width / 2;
    const centreY = rect.top + rect.height / 2;
    if (stage !== null) stage.zoomBy(factor, x ?? centreX, y ?? centreY);
    else transform(magnify(view.current, factor, ((x ?? centreX) - centreX) / frame.offsetWidth, ((y ?? centreY) - centreY) / frame.offsetHeight, { x: 1, y: 1 }));
  };
  const move = (dx: number, dy: number, slide: boolean) => {
    if (stage !== null) {
      if (slide) stage.panBy(dx, dy);
      else stage.turnBy(dx, dy);
    } else if (flatRef.current !== null) {
      transform(pan(view.current, dx / flatRef.current.offsetWidth, dy / flatRef.current.offsetHeight, { x: 1, y: 1 }));
    }
  };
  const hit = (x: number, y: number) => {
    const frame = stage === null ? flatRef.current : null;
    const display = frame?.firstElementChild;
    const rect = (stage === null ? display : boxRef.current)?.getBoundingClientRect();
    if (rect === undefined || rect.width === 0 || rect.height === 0) return false;
    let u = (x - rect.left) / rect.width;
    let v = (y - rect.top) / rect.height;
    if (frame !== null && display != null) {
      const matrix = getComputedStyle(frame).transform;
      if (matrix !== "none") {
        const local = new DOMMatrixReadOnly(matrix).inverse().transformPoint({ x: x - rect.left - rect.width / 2, y: y - rect.top - rect.height / 2, w: 0 });
        const size = getComputedStyle(display);
        u = 0.5 + local.x / Number.parseFloat(size.width);
        v = 0.5 + local.y / Number.parseFloat(size.height);
      }
    }
    const point = stage === null ? (u >= 0 && u < 1 && v >= 0 && v < 1 ? { x: u, y: v } : null) : stage.pick(u, v);
    if (point === null) return false;
    placeRef.current = () => point;
    return true;
  };
  const finish = (event: Press, cancel: boolean) => {
    fingers.current.delete(event.pointerId);
    const current = drag.current;
    if (current?.id !== event.pointerId) return;
    drag.current = null;
    if (current.kind !== "device" || remote === undefined) return;
    if (current.pending !== undefined) {
      window.clearTimeout(current.pending);
      if (cancel) return;
      remote.onPointerDown(current.press);
    }
    if (!cancel && current.moved) hit(event.clientX, event.clientY);
    remote.onPointerUp(event);
  };
  const handlers: HTMLAttributes<HTMLDivElement> = {
    onBlur(event) {
      delete event.currentTarget.dataset.autofocus;
    },
    onPointerDown(event) {
      if (event.button !== 0 || (drag.current?.kind === "device" && drag.current.pending === undefined)) return;
      const { pointerId: id, clientX: x, clientY: y } = event;
      event.currentTarget.setPointerCapture(id);
      event.currentTarget.focus({ preventScroll: true });
      fingers.current.set(id, { x, y });
      if (fingers.current.size > 1) {
        if (drag.current?.kind === "device") window.clearTimeout(drag.current.pending);
        drag.current = null;
        return;
      }
      if (remote !== undefined && hit(x, y)) {
        const current: Drag = { id, start: { x, y }, kind: "device", press: { ...event, currentTarget: event.currentTarget } };
        drag.current = current;
        if (event.pointerType === "touch") {
          current.pending = window.setTimeout(() => {
            delete current.pending;
            remote.onPointerDown(current.press);
          }, PINCH_WINDOW_MS);
        } else remote.onPointerDown(event);
      } else {
        drag.current = { id, start: { x, y }, kind: event.shiftKey || stage === null ? "pan" : "turn" };
      }
    },
    onPointerMove(event) {
      const { pointerId: id, clientX: x, clientY: y } = event;
      const points = fingers.current;
      const previous = points.get(id);
      if (previous === undefined) return;
      points.set(id, { x, y });
      if (points.size === 2) {
        const other = Array.from(points.entries()).find(([key]) => key !== id)?.[1];
        if (other === undefined) return;
        const before = Math.hypot(previous.x - other.x, previous.y - other.y);
        if (before > 0) zoomBy(Math.hypot(x - other.x, y - other.y) / before, (previous.x + other.x) / 2, (previous.y + other.y) / 2);
        move((x - previous.x) / 2, (y - previous.y) / 2, true);
        return;
      }
      const current = drag.current;
      if (current?.id !== id) return;
      const dx = x - current.start.x;
      const dy = y - current.start.y;
      if (!current.moved && Math.hypot(dx, dy) < 3) return;
      current.moved = true;
      current.start = { x, y };
      if (current.kind === "device") {
        if (current.pending !== undefined) {
          window.clearTimeout(current.pending);
          delete current.pending;
          remote?.onPointerDown(current.press);
        }
        if (hit(x, y)) remote?.onPointerMove(event);
      } else move(dx, dy, current.kind === "pan");
    },
    onPointerUp: (event) => finish(event, false),
    onPointerCancel: (event) => finish(event, true),
    onLostPointerCapture: (event) => finish(event, true),
    onDoubleClick(event) {
      if (remote === undefined || !hit(event.clientX, event.clientY)) face();
    },
    onWheel(event) {
      if (fingers.current.size !== 0) return;
      if (remote !== undefined && !event.ctrlKey) {
        if (hit(event.clientX, event.clientY)) remote.onWheel(event);
        return;
      }
      const pixels = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 300 : 1);
      zoomBy(Math.exp(-pixels * (event.ctrlKey ? 0.01 : 0.002)), event.clientX, event.clientY);
    },
    onKeyDown(event) {
      delete event.currentTarget.dataset.autofocus;
      if (event.key === "Tab" || event.key === "BrowserBack" || event.key === "BrowserForward") return;
      if ((event.altKey && (event.key === "ArrowLeft" || event.key === "ArrowRight")) || (event.metaKey && (event.key === "[" || event.key === "]"))) return;
      if (remote !== undefined) {
        keys.current.add(event.code);
        return remote.onKeyDown(event);
      }
      if (event.altKey || event.metaKey || event.ctrlKey) return;
      const arrow = arrows[event.key];
      if (arrow !== undefined) move(arrow[0], arrow[1], event.shiftKey);
      else if (event.key === "=" || event.key === "+") zoomBy(1.25);
      else if (event.key === "-") zoomBy(0.8);
      else if (event.key === "0" || event.key === "Home") face();
      else return;
      event.preventDefault();
    },
    onKeyUp(event) {
      if (keys.current.delete(event.code)) remote?.onKeyUp(event);
    },
    onPaste: remote?.onPaste,
    onContextMenu: (event) => event.preventDefault(),
  };
  const toggleInspect = () => {
    if (drag.current?.kind === "device") finish(drag.current.press, true);
    setInspect(!inspect);
  };
  return { handlers, inspect, toggleInspect: takes ? toggleInspect : undefined, face, zoomBy };
}
