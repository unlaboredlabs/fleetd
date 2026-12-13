// A phone screen's device around its picture (W859): in 3D, a model of the real device (deviceModel's numbers, drawn by
// scene.ts) that a drag turns and that folds, opens and turns with its simulator; flat, the same device face on, drawn
// with CSS around the picture itself. Either way the picture fills the lit display exactly: the frame is built from the
// picture's own shape, so nothing is letterboxed, and a Duo's cover shows in a Duo's cover, never a plain iPhone.
// The toolbar beside it (DeviceRail) has the device's controls while it's yours, and always the view's: 3D or flat, and
// back to facing you, fitted. 3D is the default where WebGL runs on a graphics card; a software renderer starts flat.
//
// The picture comes as a ScreenSurface (surface.ts): its canvas is the 3D display's texture, redrawn on each picture,
// and in the flat frame it is the display itself. While the screen is yours, a press on the 3D display goes to the
// device at the point under it; anywhere else a drag turns the model.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import { Text } from "../../ui";
import { useDeviceGestures, type FrameInput } from "./deviceGestures";
import { bodyOf, flatOf, poseOf, type Body, type Pose } from "./deviceModel";
import type { Stage } from "./scene";
import type { ScreenSurface } from "./surface";
import { webgl, type Webgl } from "./webgl";
import { keyframesOf, moveOf, MOVE_MS, turnBetween, type Box } from "./turn";
import s from "./sessions.module.css";

/** Where a point of the viewport falls on the picture, as fractions from its top left; null off it. */
export type Place = (clientX: number, clientY: number) => { x: number; y: number } | null;

/** 3D or flat, as this computer last had it. */
export type ViewMode = "3d" | "flat";
const MODE_KEY = "fleetd.screens.view";
const storedMode = (): ViewMode | undefined => {
  const v = window.localStorage.getItem(MODE_KEY);
  return v === "3d" || v === "flat" ? v : undefined;
};

/** The 3D view's state, for the toolbar's view buttons. */
export interface StageView {
  readonly mode: ViewMode;
  readonly setMode: (mode: ViewMode) => void;
  readonly face: () => void;
  readonly zoomBy: (factor: number) => void;
  readonly inspect: boolean;
  readonly toggleInspect: (() => void) | undefined;
  /** 3D can't start here (no WebGL): only flat. */
  readonly flatOnly: boolean;
}

/** A device's body and pose for a session's device and picture: stable while they don't change. */
export function useDevice(kind: string | undefined, model: string | undefined, fold: string | undefined, orientation: string | undefined, size: { width: number; height: number } | undefined) {
  const w = size?.width ?? 0;
  const h = size?.height ?? 0;
  const body = useMemo(() => bodyOf(kind, model, w === 0 ? undefined : { width: w, height: h }), [kind, model, w, h]);
  const pose = useMemo(() => (body === undefined ? undefined : poseOf(body, fold, orientation, w === 0 ? undefined : { width: w, height: h })), [body, fold, orientation, w, h]);
  return { body, pose };
}

export function DeviceStage({
  body,
  pose,
  surface,
  flatOnly,
  screen,
  rail,
  input,
  placeRef,
  label,
  waiting,
}: {
  body: Body;
  pose: Pose;
  /** The picture; absent until its first one. */
  surface: ScreenSurface | undefined;
  flatOnly: boolean;
  /** The display's own element in the flat frame: the picture, and the words on an empty one. */
  screen: (style: CSSProperties) => ReactNode;
  /** The toolbar, given the view's state. */
  rail: (view: StageView) => ReactNode;
  input: FrameInput;
  /** Set to the 3D display's point lookup while 3D shows, for `input`'s coordinates. */
  placeRef: RefObject<Place | null>;
  label: string;
  waiting?: string | undefined;
}) {
  // What the person chose on this computer, if they have.
  const [chosen, setChosen] = useState<ViewMode | undefined>(storedMode);
  // This window's WebGL (webgl.ts, probed once): none is flat only; a software renderer is flat unless the person chose
  // 3D here. A stage that then fails to start says none.
  const [renderer, setRenderer] = useState<Webgl>(webgl);
  const setMode = (m: ViewMode) => {
    window.localStorage.setItem(MODE_KEY, m);
    setChosen(m);
  };
  const failed = flatOnly || renderer === "none";
  const three = !failed && (chosen === "3d" || (chosen === undefined && renderer === "gpu"));
  const box = useRef<HTMLDivElement>(null);
  const flat = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const stage = useStage(three, box, canvas, body, pose, surface, setRenderer);
  const { handlers, inspect, toggleInspect, face, zoomBy } = useDeviceGestures(box, flat, stage, input, placeRef, pose);
  const controls = input !== undefined && !inspect;
  const aspect = flatOf(body, pose).aspect;
  const view: StageView = {
    mode: three ? "3d" : "flat",
    setMode,
    face,
    inspect,
    toggleInspect,
    zoomBy,
    flatOnly: failed,
  };
  return (
    <div className={s.deviceAt} data-mode={view.mode} data-wide={aspect > 1 || undefined} style={{ "--aspect": String(aspect) } as CSSProperties}>
      <div
        ref={box}
        className={s.model}
        role={controls ? "application" : "group"}
        aria-label={controls ? `${label}: your clicks and keys go to it` : `${label}: ${three ? "drag or use arrow keys to turn, " : ""}scroll to zoom, double-click or press 0 to fit`}
        tabIndex={0}
        {...handlers}
      >
        <Flat body={body} pose={pose} screen={screen} away={stage !== null} frame={flat} />
        {three ? <canvas ref={canvas} className={s.modelCanvas} data-stage="" style={{ visibility: stage === null ? "hidden" : "visible" }} /> : null}
        {waiting === undefined ? null : <span className={s.waiting} role="status"><Text size="xs" tone="quiet">{waiting}</Text></span>}
      </div>
      {rail(view)}
    </div>
  );
}

/** The device flat, face on: a CSS frame the picture's shape, its corners the device's, an island, an iPad's camera, an open Duo's crease. */
function Flat({ body, pose, screen, away, frame: ref }: { body: Body; pose: Pose; screen: (style: CSSProperties) => ReactNode; away: boolean; frame: RefObject<HTMLDivElement | null> }) {
  const f = flatOf(body, pose);
  const last = useRef<{ box: Box; roll: number } | null>(null);
  // Turned or folded, it moves to its new shape from where it stood (turn.ts) rather than jumping.
  useLayoutEffect(() => {
    const el = ref.current;
    if (el === null) return;
    const box = { width: el.offsetWidth, height: el.offsetHeight };
    const was = last.current;
    last.current = { box, roll: pose.roll };
    if (was === null || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const move = moveOf(was.box, box, turnBetween(ROLL_WORD[was.roll], ROLL_WORD[pose.roll]));
    if (move !== null) el.animate(keyframesOf(move), { duration: MOVE_MS, easing: EASE });
  }, [f.aspect, pose.roll, ref]);
  const pct = (n: number) => `calc(var(--w) * ${String(n)})`;
  const radius = (r: readonly number[]) => r.map(pct).join(" ");
  return (
    <div className={s.flatAt} data-away={away ? "" : undefined} inert={away} aria-hidden={away || undefined} style={{ "--aspect": String(f.aspect) } as CSSProperties}>
      <div
        ref={ref}
        className={s.flat}
        data-kind={body.kind}
        data-form={body.kind === "phone" ? body.form : undefined}
        data-roll={pose.roll}
        data-panel={pose.panel}
        style={{ borderRadius: radius(f.outer), padding: `calc(var(--w) * ${String(f.bezelX)})`, "--finish": hex(body.finish.frame) } as CSSProperties}
      >
        {screen({ borderRadius: radius(f.inner), aspectRatio: String(f.screenAspect), width: "100%" })}
        {f.island === undefined ? null : (
          <span
            className={s.island}
            aria-hidden
            style={{
              left: `calc(var(--w) * ${String(f.bezelX)} + (100% - 2 * var(--w) * ${String(f.bezelX)}) * ${String(f.island.left)})`,
              top: `calc(var(--w) * ${String(f.bezelX)} + (100% - 2 * var(--w) * ${String(f.bezelX)}) * ${String(f.island.top)})`,
              width: `calc((100% - 2 * var(--w) * ${String(f.bezelX)}) * ${String(f.island.width)})`,
              height: `calc((100% - 2 * var(--w) * ${String(f.bezelX)}) * ${String(f.island.height)})`,
            }}
          />
        )}
        {f.lens === undefined ? null : (
          <span
            className={s.lens}
            aria-hidden
            style={{ left: `${String(f.lens.left * 100)}%`, top: `${String(f.lens.top * 100)}%`, width: `${String(f.lens.width * 100)}%`, height: `${String(f.lens.height * 100)}%` }}
          />
        )}
        {f.crease === undefined ? null : <span className={s.crease} data-crease={f.crease} aria-hidden />}
      </div>
    </div>
  );
}

const ROLL_WORD: Readonly<Record<number, string>> = { 0: "portrait", 90: "landscape_left", [-90]: "landscape_right", 180: "portrait_upside_down" };
const hex = (n: number) => `#${n.toString(16).padStart(6, "0")}`;

/** tokens.css --ease-spring, sampled (WAAPI takes no var()). */
const EASE =
  "linear(0, 0.056 5%, 0.177 10%, 0.316 15%, 0.449 20%, 0.566 25%, 0.665 30%, 0.744 35%, 0.807 40%, 0.855 45%, 0.893 50%, 0.921 55%, 0.942 60%, 0.958 65%, 0.969 70%, 0.978 75%, 0.984 80%, 0.988 85%, 0.992 90%, 0.994 95%, 1)";

function useStage(
  three: boolean,
  box: RefObject<HTMLDivElement | null>,
  canvas: RefObject<HTMLCanvasElement | null>,
  body: Body,
  pose: Pose,
  surface: ScreenSurface | undefined,
  onRenderer: (renderer: "gpu" | "software" | "none") => void,
) {
  // The stage, once three.js (its own chunk, loaded only for a 3D device) has made it.
  const [made, setMade] = useState<Stage | null>(null);
  const [ready, setReady] = useState<Stage | null>(null);
  const measure = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    if (!three) return undefined;
    const el = canvas.current;
    const holder = box.current;
    if (el === null || holder === null) return undefined;
    let gone = false;
    let built: Stage | undefined;
    let observer: ResizeObserver | undefined;
    void import("./scene").then(
      ({ createStage }) => {
        if (gone) return;
        try {
          built = createStage(el);
        } catch {
          onRenderer("none");
          return;
        }
        const st = built;
        onRenderer(st.software() ? "software" : "gpu");

        let last: Box | undefined;
        measure.current = () => {
          const width = holder.clientWidth;
          const height = holder.clientHeight;
          if (width === last?.width && height === last.height) return;
          last = { width, height };
          st.resize(width, height);
        };
        observer = new ResizeObserver(measure.current);
        observer.observe(holder);
        setMade(st);
      },
      () => onRenderer("none"),
    );
    return () => {
      gone = true;
      observer?.disconnect();
      measure.current = null;
      setMade(null);
      setReady(null);
      built?.dispose();
    };
  }, [three, box, canvas, onRenderer]);
  useLayoutEffect(() => {
    measure.current?.();
    made?.set({ body, pose });
  }, [made, body, pose]);
  // The picture: its canvas the display's texture, redrawn on each new picture.
  useEffect(() => {
    if (made === null) return undefined;
    made.picture(surface?.element);
    if (surface === undefined) return undefined;
    let frame: number | undefined;
    const reveal = () => {
      frame ??= requestAnimationFrame(() => setReady(made));
    };
    if (surface.width > 0) reveal();
    const stop = surface.onPicture(() => {
      made.changed();
      reveal();
    });
    return () => {
      stop();
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [made, surface]);
  return three && surface !== undefined ? ready : null;
}
