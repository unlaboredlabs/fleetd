// A project's bot, as the desktop draws it (its shared/bot.ts and ui/primitives/Bot.tsx): one character for every
// project without a picture, whose motion says its state, in react-native-svg. It has no circle: its body alone, in
// the shape (BOT_BODIES) and color (BOT_PAINT) picked for it, cropped to fill its box (CROP), is the picture. Its hops
// and slumps reach a little past the box, so it's drawn on a canvas REACH larger on each side, never clipped. Its rig
// lives in a shared value and steps on the UI thread, in a frame callback that runs only while beingLife.ts says it
// moves (a live state on screen, a moment, a change settling); each frame poses the body and draws both eyes from the
// rig's springs, drawn again at a rate of its own (beingDraw.ts). A new `state` blends from wherever it is. At rest
// nothing runs.
//
// A lit bot's glow is its eyes blurred beneath them (beingDraw.ts glowDrawn): on iOS their own layer's shadow, which
// the render server blurs as it composites, off the main thread; on Android an SVG filter.
import { NavigationContext } from "@react-navigation/native";
import { useContext, useEffect, useId, useRef, useState, type ComponentRef } from "react";
import { Dimensions, Platform, View } from "react-native";
import Animated, { runOnJS, runOnUI, useAnimatedProps, useAnimatedStyle, useFrameCallback, useSharedValue } from "react-native-reanimated";
import Svg, { Defs, FeGaussianBlur, Filter, G, Path, type GProps, type PathProps } from "react-native-svg";
import { advanceRig, BOT_BODIES, CROP, DIMMED, REACH, drawnAt, frameOf, LARGE, moment, newRig, paintOf, setRigState, shapeOf, type BotState, type Frame, type Rig } from "../desktop";
import { drawEveryMs, drawStep, glowDrawn, glowShadowOpacity } from "../beingDraw";
import { useTheme } from "../theme";
import { bringToLife, useAppShown, type Life } from "./beingLife";
import { useReduceMotion } from "./motion";

const AnimatedG = Animated.createAnimatedComponent(G);
const AnimatedPath = Animated.createAnimatedComponent(Path);

/** A glow dimmer than this is drawn as none. */
const GLOW_LIT = 0.01;
/** The glow's blur, its standard deviation in points: what FeGaussianBlur's stdDeviation is on iOS, whatever the
 * viewBox, and a layer's shadowRadius. */
const GLOW_BLUR = 2.4;

const VIEW = `${String(CROP.x - REACH)} ${String(CROP.y - REACH)} ${String(CROP.w + 2 * REACH)} ${String(CROP.w + 2 * REACH)}`;

export function Being({ state, size, color, shape }: { state: BotState; size: number; color?: string | undefined; shape?: string | undefined }) {
  const t = useTheme();
  const reduce = useReduceMotion();
  const nav = useContext(NavigationContext);
  const id = useId().replace(/[^\w-]/g, "");
  const ref = useRef<ComponentRef<typeof View>>(null);
  const p = paintOf(color, t.dark);
  // The rig lives as long as the bot at its size; its first frame is drawn settled in the state it arrives in. Its
  // small-size rules go by the size its body is drawn at, its life on its own by its box.
  const [first] = useState(() => newRig(state, drawnAt(size), Math.floor(Math.random() * 2 ** 31), size >= LARGE));
  const [firstFrame] = useState(() => frameOf(first));
  // Its glow, a blur even while it's dark, is drawn only while it's lit (a bot that needs you), as the frames say, and
  // not on the app's first frame (beingLife.ts).
  const [lit, setLit] = useState(() => first.glow && firstFrame.glow > GLOW_LIT);
  const shown = useAppShown();
  const glow = glowDrawn(Platform.OS, first.glow && lit && shown, p.glowA);
  const litNow = useSharedValue(lit);
  // The paint's glow, read by the drawings as they go: its life keeps the first render's `settle`, so a paint read from
  // the render would be the first one (a mono bot's after the theme changes, a bot's before it was recolored).
  const glowA = useSharedValue(p.glowA);
  // The glow's shadow opacity, set only as it changes (as it fades in or out), so a steady glow costs no work.
  const shadowA = useSharedValue(glowShadowOpacity(p.glowA, firstFrame));
  const rig = useSharedValue<Rig>(first);
  const frame = useSharedValue<Frame>(firstFrame);
  const calm = useSharedValue(reduce);
  // Read by its life as it goes, so turning Reduce Motion on or off keeps the same life, which then settles it.
  const reduced = useRef(reduce);
  const at = useRef(state);
  const life = useRef<Life | null>(null);

  const every = drawEveryMs(size);
  /** Since it was last drawn, in ms. */
  const sinceDrawn = useSharedValue(0);
  /** Its pose from the rig, and its glow drawn while lit. */
  const draw = (r: Rig) => {
    "worklet";
    const next = frameOf(r);
    frame.value = next;
    const a = glowShadowOpacity(glowA.value, next);
    if (Math.abs(a - shadowA.value) > 0.002) shadowA.value = a;
    if (r.glow && next.glow > GLOW_LIT !== litNow.value) {
      litNow.value = next.glow > GLOW_LIT;
      runOnJS(setLit)(litNow.value);
    }
  };
  const tick = useFrameCallback((info) => {
    // Null on the first frame after a start: a bot that slept goes on from where it was.
    const ms = info.timeSincePreviousFrame ?? 0;
    const step = drawStep(sinceDrawn.value, ms, every);
    sinceDrawn.value = step.since;
    rig.modify((r) => {
      "worklet";
      advanceRig(r, ms / 1000, calm.value);
      if (step.draw) draw(r);
      return r;
    }, false);
  }, false);
  // Stopped between drawings: drawn once more, as it came to rest.
  const settle = () => {
    "worklet";
    sinceDrawn.value = 0;
    draw(rig.value);
  };

  useEffect(() => {
    const l = bringToLife({
      solo: first.solo,
      idle: () => at.current === "idle",
      calm: () => reduced.current,
      run: (on) => {
        tick.setActive(on);
        if (!on) runOnUI(settle)();
      },
      moment: () =>
        rig.modify((r) => {
          "worklet";
          moment(r);
          return r;
        }, false),
      visible: () =>
        new Promise((resolve) => {
          const view = ref.current;
          if (view === null || nav?.isFocused() === false) return resolve(false);
          view.measureInWindow((x: number, y: number, w: number, h: number) => {
            const win = Dimensions.get("window");
            resolve(w > 0 && y + h > 0 && y < win.height && x + w > 0 && x < win.width);
          });
        }),
    });
    life.current = l;
    return () => {
      l.release();
      life.current = null;
    };
  }, [first, nav, rig, tick]);

  // A new paint (another color, or the theme) glows as strong as it does, the bot moving or not.
  useEffect(() => {
    glowA.value = p.glowA;
    shadowA.value = glowShadowOpacity(p.glowA, frame.value);
  }, [p.glowA, glowA, shadowA, frame]);

  // Reduce Motion turned on mid-loop: the same life runs on while the springs settle into the still pose.
  useEffect(() => {
    if (reduced.current === reduce) return;
    reduced.current = reduce;
    calm.value = reduce;
    life.current?.wake();
  }, [reduce, calm]);

  useEffect(() => {
    if (at.current === state) return;
    at.current = state;
    rig.modify((r) => {
      "worklet";
      setRigState(r, state, calm.value);
      return r;
    }, false);
    life.current?.wake();
  }, [state, rig, calm]);

  // `matrix` is the native prop react-native-svg turns a transform into; its JS types don't name it.
  const body = useAnimatedProps(() => ({ matrix: frame.value.body as unknown as number[] }) as Partial<GProps>);
  const eyes = useAnimatedProps(() => ({ fillOpacity: 1 - DIMMED * frame.value.dim }) as Partial<GProps>);
  const glowing = useAnimatedProps(() => ({ opacity: p.glowA * frame.value.glow }) as Partial<GProps>, [p.glowA]);
  const shadow = useAnimatedStyle(() => ({ shadowOpacity: shadowA.value }));
  const shadowBody = useAnimatedProps(() => ({ matrix: frame.value.body as unknown as number[] }) as Partial<GProps>);
  const left = useAnimatedProps(() => ({ d: frame.value.eyes[0] }) as Partial<PathProps>);
  const right = useAnimatedProps(() => ({ d: frame.value.eyes[1] }) as Partial<PathProps>);
  const leftGlow = useAnimatedProps(() => ({ d: frame.value.eyes[0] }) as Partial<PathProps>);
  const rightGlow = useAnimatedProps(() => ({ d: frame.value.eyes[1] }) as Partial<PathProps>);

  const out = (size * REACH) / CROP.w;
  const canvas = size + 2 * out;
  const place = { position: "absolute", left: -out, top: -out, width: canvas, height: canvas } as const;
  const filtered = glow === "filter";
  const shadowed = glow === "shadow";
  const eyesDrawn = (
    <AnimatedG animatedProps={eyes} fill={p.eye}>
      <AnimatedPath animatedProps={left} />
      <AnimatedPath animatedProps={right} />
    </AnimatedG>
  );
  return (
    <View ref={ref} style={{ width: size, height: size }}>
      <Svg width={canvas} height={canvas} viewBox={VIEW} style={place}>
        {filtered ? (
          <Defs>
            <Filter id={`${id}g`} x="-60%" y="-60%" width="220%" height="220%">
              <FeGaussianBlur stdDeviation={GLOW_BLUR} />
            </Filter>
          </Defs>
        ) : null}
        <AnimatedG animatedProps={body}>
          <Path d={BOT_BODIES[shapeOf(shape)]} fill={p.body} />
          {filtered ? (
            <AnimatedG animatedProps={glowing} filter={`url(#${id}g)`} fill={p.eye}>
              <AnimatedPath animatedProps={leftGlow} />
              <AnimatedPath animatedProps={rightGlow} />
            </AnimatedG>
          ) : null}
          {shadowed ? null : eyesDrawn}
        </AnimatedG>
      </Svg>
      {shadowed ? (
        <Animated.View style={[place, { shadowColor: p.eye, shadowOffset: { width: 0, height: 0 }, shadowRadius: GLOW_BLUR }, shadow]}>
          <Svg width={canvas} height={canvas} viewBox={VIEW}>
            <AnimatedG animatedProps={shadowBody}>{eyesDrawn}</AnimatedG>
          </Svg>
        </Animated.View>
      ) : null}
    </View>
  );
}
