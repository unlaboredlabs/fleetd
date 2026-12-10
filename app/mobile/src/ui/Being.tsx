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
import { memo, useContext, useEffect, useId, useRef, useState, type ComponentRef } from "react";
import { Dimensions, Platform, View } from "react-native";
import Animated, { runOnJS, runOnUI, useAnimatedProps, useAnimatedStyle, useFrameCallback, useSharedValue, type SharedValue } from "react-native-reanimated";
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

/**
 * A project's bot: idle bots in lists render a lightweight static SVG (0 SharedValues, 0 FrameCallbacks, 0 animated
 * worklets) until their state changes or the conductor picks them for a blink/glance moment, then seamlessly upgrade to
 * the live Reanimated rig from the exact same settled pose.
 */
export const Being = memo(function Being({ state, size, color, shape }: { state: BotState; size: number; color?: string | undefined; shape?: string | undefined }) {
  const solo = size >= LARGE;
  const [awake, setAwake] = useState(() => solo || state !== "idle");
  const pendingMoment = useRef(false);
  useEffect(() => {
    if (!awake && (solo || state !== "idle")) setAwake(true);
  }, [awake, solo, state]);

  if (!awake) {
    return (
      <IdleBeing
        size={size}
        color={color}
        shape={shape}
        onWake={(withMoment) => {
          if (withMoment) pendingMoment.current = true;
          setAwake(true);
        }}
      />
    );
  }
  return <LiveBeing state={state} size={size} color={color} shape={shape} startWithMoment={pendingMoment.current} />;
});

/** Static settled idle pose registered with beingLife so the conductor can still pick it for a blink/glance moment. */
function IdleBeing({ size, color, shape, onWake }: { size: number; color?: string | undefined; shape?: string | undefined; onWake: (withMoment: boolean) => void }) {
  const t = useTheme();
  const reduce = useReduceMotion();
  const nav = useContext(NavigationContext);
  const ref = useRef<ComponentRef<typeof View>>(null);
  const reduced = useRef(reduce);
  reduced.current = reduce;
  const wakeRef = useRef(onWake);
  wakeRef.current = onWake;
  const [firstFrame] = useState(() => frameOf(newRig("idle", drawnAt(size), 1, false)));

  useEffect(() => {
    const l = bringToLife({
      solo: false,
      idle: () => true,
      calm: () => reduced.current,
      run: (on) => {
        if (on) wakeRef.current(false);
      },
      moment: () => wakeRef.current(true),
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
    return () => l.release();
  }, [nav]);

  const p = paintOf(color, t.dark);
  const out = (size * REACH) / CROP.w;
  const canvas = size + 2 * out;
  const place = { position: "absolute", left: -out, top: -out, width: canvas, height: canvas } as const;
  return (
    <View ref={ref} style={{ width: size, height: size }}>
      <Svg width={canvas} height={canvas} viewBox={VIEW} style={place}>
        <G matrix={firstFrame.body as unknown as number[]}>
          <Path d={BOT_BODIES[shapeOf(shape)]} fill={p.body} />
          <G fill={p.eye} fillOpacity={1 - DIMMED * firstFrame.dim}>
            <Path d={firstFrame.eyes[0]} />
            <Path d={firstFrame.eyes[1]} />
          </G>
        </G>
      </Svg>
    </View>
  );
}

function LiveBeing({ state, size, color, shape, startWithMoment = false }: { state: BotState; size: number; color?: string | undefined; shape?: string | undefined; startWithMoment?: boolean }) {
  const t = useTheme();
  const reduce = useReduceMotion();
  const nav = useContext(NavigationContext);
  const id = useId().replace(/[^\w-]/g, "");
  const ref = useRef<ComponentRef<typeof View>>(null);
  const p = paintOf(color, t.dark);
  const [first] = useState(() => {
    const r = newRig(state, drawnAt(size), Math.floor(Math.random() * 2 ** 31), size >= LARGE);
    if (startWithMoment) moment(r);
    return r;
  });
  const [firstFrame] = useState(() => frameOf(first));
  const [lit, setLit] = useState(() => first.glow && firstFrame.glow > GLOW_LIT);
  const shown = useAppShown();
  const glow = glowDrawn(Platform.OS, first.glow && lit && shown, p.glowA);
  const litNow = useSharedValue(lit);
  const glowA = useSharedValue(p.glowA);
  const shadowA = useSharedValue(glowShadowOpacity(p.glowA, firstFrame));
  const rig = useSharedValue<Rig>(first);
  const frame = useSharedValue<Frame>(firstFrame);
  const calm = useSharedValue(reduce);
  const reduced = useRef(reduce);
  const at = useRef(state);
  const life = useRef<Life | null>(null);

  const every = drawEveryMs(size);
  const sinceDrawn = useSharedValue(0);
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
    if (startWithMoment) l.wake();
    return () => {
      l.release();
      life.current = null;
    };
  }, [first, nav, rig, tick, startWithMoment]);

  useEffect(() => {
    glowA.value = p.glowA;
    shadowA.value = glowShadowOpacity(p.glowA, frame.value);
  }, [p.glowA, glowA, shadowA, frame]);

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

  const body = useAnimatedProps(() => ({ matrix: frame.value.body as unknown as number[] }) as Partial<GProps>);
  const eyes = useAnimatedProps(() => ({ fillOpacity: 1 - DIMMED * frame.value.dim }) as Partial<GProps>);
  const left = useAnimatedProps(() => ({ d: frame.value.eyes[0] }) as Partial<PathProps>);
  const right = useAnimatedProps(() => ({ d: frame.value.eyes[1] }) as Partial<PathProps>);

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
          {filtered ? <FilteredGlow id={id} frame={frame} glowA={p.glowA} eyeColor={p.eye} /> : null}
          {shadowed ? null : eyesDrawn}
        </AnimatedG>
      </Svg>
      {shadowed ? <ShadowedGlow place={place} canvas={canvas} eyeColor={p.eye} shadowA={shadowA} frame={frame} eyesDrawn={eyesDrawn} /> : null}
    </View>
  );
}

/** Mounted only when a bot's glow uses an SVG filter (Android): avoids allocating 3 unused animated worklets for unlit bots. */
function FilteredGlow({ id, frame, glowA, eyeColor }: { id: string; frame: SharedValue<Frame>; glowA: number; eyeColor: string }) {
  const glowing = useAnimatedProps(() => ({ opacity: glowA * frame.value.glow }) as Partial<GProps>, [glowA]);
  const leftGlow = useAnimatedProps(() => ({ d: frame.value.eyes[0] }) as Partial<PathProps>);
  const rightGlow = useAnimatedProps(() => ({ d: frame.value.eyes[1] }) as Partial<PathProps>);
  return (
    <AnimatedG animatedProps={glowing} filter={`url(#${id}g)`} fill={eyeColor}>
      <AnimatedPath animatedProps={leftGlow} />
      <AnimatedPath animatedProps={rightGlow} />
    </AnimatedG>
  );
}

/** Mounted only when a bot's glow uses an iOS shadow layer: avoids allocating 2 unused animated hooks for unlit bots. */
function ShadowedGlow({
  place,
  canvas,
  eyeColor,
  shadowA,
  frame,
  eyesDrawn,
}: {
  place: { readonly position: "absolute"; readonly left: number; readonly top: number; readonly width: number; readonly height: number };
  canvas: number;
  eyeColor: string;
  shadowA: SharedValue<number>;
  frame: SharedValue<Frame>;
  eyesDrawn: React.ReactNode;
}) {
  const shadow = useAnimatedStyle(() => ({ shadowOpacity: shadowA.value }));
  const shadowBody = useAnimatedProps(() => ({ matrix: frame.value.body as unknown as number[] }) as Partial<GProps>);
  return (
    <Animated.View style={[place, { shadowColor: eyeColor, shadowOffset: { width: 0, height: 0 }, shadowRadius: GLOW_BLUR }, shadow]}>
      <Svg width={canvas} height={canvas} viewBox={VIEW}>
        <AnimatedG animatedProps={shadowBody}>{eyesDrawn}</AnimatedG>
      </Svg>
    </Animated.View>
  );
}
