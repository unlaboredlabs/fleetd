// A list row that swipes as a chat in iOS 26's Messages (the motion's numbers and why: swipe.ts). The row lifts into a
// rounded grey card and follows the finger; coloured circles pop in beside it, each with its SF Symbol. Let go past
// halfway (or flick) and it stays open: a circle's tap runs it. Past the commit point the first circle stretches into a
// capsule across the gap, the row jumps ahead with a tick, and letting go there runs it and the row springs back.
// Everything moves on the UI thread with Reanimated's springs, which jump straight to their end under Reduce Motion.
// One row is open at a time (SwipeGroup, swipe.ts): a touch anywhere closes it (another row, the list's space, the
// navigation bar, the list scrolling), and so do a filter picked and leaving the list; a touch that closes it does
// nothing else. VoiceOver has the same actions on the row itself (ui/HoldMenu.tsx), and the circles' labels.
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, { interpolateColor, ReduceMotion, useAnimatedReaction, useAnimatedStyle, useDerivedValue, useSharedValue, withSpring, type SharedValue } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { BODY, BUTTON, CARD_RADIUS, circles, closed, drag, FADE, grab, handedVelocity, openDistance, POP, release, shouldClose, SLOP, SURFACE, swallows, tapCloses, touchCloses, touchDown, type Drag, type Opened } from "../swipe";
import { useTheme } from "../theme";
import { useDrawerListGround } from "./drawerGesture";
import { haptics } from "./haptics";
import { Icon, type IconName } from "./Icon";

export interface SwipeAction {
  readonly label: string;
  readonly icon: IconName;
  readonly color: string;
  readonly onPress: () => void;
}

/** A list whose rows swipe: its open row, one at a time (swipe.ts). */
export interface Swipes {
  readonly open: SharedValue<Opened>;
  /** Whether the touch going down now came down on a row, which closes what's open itself. */
  readonly onRow: { current: boolean };
  /** Close the open row: the list starts to scroll, a filter is picked, the search field is focused. */
  readonly close: () => void;
  /** onTouchStart around the list and its navigation bar: a touch away from its rows closes the open row. */
  readonly touched: () => void;
}

const Group = createContext<Swipes | null>(null);

export const useSwipeGroup = (): Swipes => {
  const open = useSharedValue<Opened>(null);
  const onRow = useRef(false);
  return useMemo(
    () => ({
      open,
      onRow,
      close: () => {
        open.value = null;
      },
      touched: () => {
        if (touchCloses(open.value, onRow.current)) open.value = null;
        onRow.current = false;
      },
    }),
    [open],
  );
};

/** The group the list's screen sits in (SwipeGroup). */
export const useSwipes = (): Swipes => {
  const group = useContext(Group);
  if (group === null) throw new Error("useSwipes outside a SwipeGroup");
  return group;
};

export function SwipeGroup({ swipes, children }: { swipes: Swipes; children: ReactNode }) {
  return <Group.Provider value={swipes}>{children}</Group.Provider>;
}

const reduce = { reduceMotion: ReduceMotion.System } as const;
const body = { ...BODY, ...reduce };
const surface = { ...SURFACE, ...reduce };
const pop = { ...POP, ...reduce };
const fade = { ...FADE, ...reduce };

/** The most circles a side has (circlesOf). */
const MOST = 2;

/** Packed non-spring row metadata: keeps idle list rows to 4 SharedValues instead of 16 while preserving all UI-thread springs. */
interface SwipeMeta {
  readonly held: Opened;
  readonly closing: boolean;
  readonly width: number;
  readonly height: number;
  readonly dir: 1 | -1;
  readonly target: number;
  readonly drag: Drag;
  readonly from: number;
  readonly dragging: boolean;
  readonly ignored: boolean;
  readonly springing: boolean;
  readonly aimTo: number;
  readonly aimArmed: boolean;
  readonly aimDragging: boolean;
}

const INITIAL_META: SwipeMeta = {
  held: null,
  closing: false,
  width: 0,
  height: 0,
  dir: 1,
  target: 0,
  drag: { initial: 0, adjust: 0, armed: false },
  from: 0,
  dragging: false,
  ignored: false,
  springing: false,
  aimTo: 0,
  aimArmed: false,
  aimDragging: false,
};

export interface SwipeRowProps {
  readonly id: string;
  /** Swiping right: the first is the outermost, and a full swipe runs it. */
  readonly leading: readonly SwipeAction[];
  /** Swiping left, the same. */
  readonly trailing: readonly SwipeAction[];
  readonly children: (tap: (run: () => void) => () => void, lifted: SharedValue<number>) => ReactNode;
}

/**
 * The row. `children` gets `tap`, to wrap what a tap on the row does (it only closes an open row), and `lifted`, 0 to 1
 * as the card lifts, which the row's own separator fades with.
 */
export function SwipeRow(props: SwipeRowProps) {
  const group = useContext(Group);
  if (group !== null) return <SwipeRowInner {...props} group={group} open={group.open} />;
  return <SwipeRowSolo {...props} />;
}

function SwipeRowSolo(props: SwipeRowProps) {
  const open = useSharedValue<Opened>(null);
  return <SwipeRowInner {...props} group={null} open={open} />;
}

function SwipeRowInner({
  id,
  leading,
  trailing,
  children,
  group,
  open,
}: SwipeRowProps & {
  group: Swipes | null;
  open: SharedValue<Opened>;
}) {
  const t = useTheme();
  const ground = useDrawerListGround() ?? t.bg;
  /** How far the row is across (along `meta.dir`), capsule expansion, and card lift/opacity (identical surface spring). */
  const x = useSharedValue(0);
  const expansion = useSharedValue(0);
  const lift = useSharedValue(0);
  const meta = useSharedValue<SwipeMeta>(INITIAL_META);
  // The circles and top-edge mask only mount while the row is swiped out: a list of closed rows mounts none.
  const [side, setSide] = useState<0 | 1 | -1>(0);
  const actions = side === 1 ? leading : side === -1 ? trailing : [];

  const counts = { leading: Math.min(MOST, leading.length), trailing: Math.min(MOST, trailing.length) };
  // What a full swipe runs: the row's newest actions, read when it commits.
  const latest = useRef({ leading, trailing });
  latest.current = { leading, trailing };

  const pan = useMemo(() => {
    const count = (d: number): number => {
      "worklet";
      return d > 0 ? counts.leading : counts.trailing;
    };
    const settle = (to: number, velocity: number, m: SwipeMeta) => {
      "worklet";
      meta.value = { ...m, target: to, dragging: false, springing: false, aimTo: to, aimArmed: false, aimDragging: false };
      x.value = withSpring(to, { ...body, velocity: handedVelocity(velocity, x.value, to) }, (done) => {
        if (done === true && to === 0 && meta.value.target === 0) scheduleOnRN(setSide, 0);
      });
      expansion.value = withSpring(0, body);
      lift.value = withSpring(to > 0 ? 1 : 0, surface);
      if (to === 0) open.value = closed(open.value, id);
    };
    const run = (d: number) => (d > 0 ? latest.current.leading : latest.current.trailing)[0]?.onPress();
    return Gesture.Pan()
      .activeOffsetX([-SLOP, SLOP])
      .failOffsetY([-SLOP, SLOP])
      // A finger down on this row closes another open one at once, before it's a swipe, a tap or a hold.
      .onBegin(() => {
        const down = touchDown(open.value, id);
        meta.value = { ...meta.value, held: down.held, closing: swallows(down.held, id) };
        open.value = down.open;
      })
      .onStart((e) => {
        const m = meta.value;
        // Another row was open: this touch only closed it, as in Messages.
        if (m.closing) {
          meta.value = { ...m, ignored: true };
          return;
        }
        const out = Math.abs(x.value) > 0.5 || m.target !== 0;
        const dir: 1 | -1 = !out ? (e.translationX > 0 ? 1 : -1) : m.dir;
        const n = count(dir);
        if (n === 0) {
          meta.value = { ...m, dir, ignored: true };
          return;
        }
        open.value = id;
        scheduleOnRN(setSide, dir);
        meta.value = {
          ...m,
          dir,
          drag: grab(x.value, expansion.value, n, m.width),
          from: e.translationX,
          dragging: true,
          ignored: false,
          springing: Math.abs(x.value - m.target) > 0.5,
        };
        lift.value = withSpring(1, surface);
      })
      .onUpdate((e) => {
        const m = meta.value;
        if (m.ignored || !m.dragging) return;
        const n = count(m.dir);
        const along = (e.translationX - m.from) * m.dir;
        const fromEdge = m.dir > 0 ? m.width - e.absoluteX : e.absoluteX;
        const next = drag(m.drag, along, e.velocityX * m.dir, fromEdge, n, m.width);
        if (next.drag.armed !== m.drag.armed) {
          scheduleOnRN(haptics.select);
          expansion.value = withSpring(next.drag.armed ? 1 : 0, body);
        }
        // Once armed, the row springs to where the finger puts it for the rest of the swipe, so the jump ahead and
        // back again glide rather than snap.
        const springing = m.springing || next.drag.armed;
        x.value = springing ? withSpring(next.to, body) : next.to;
        meta.value = {
          ...m,
          target: next.to,
          drag: next.drag,
          springing,
          aimTo: next.to,
          aimArmed: next.drag.armed,
          aimDragging: true,
        };
      })
      .onFinalize((e, success) => {
        const m = meta.value;
        if (m.ignored || !m.dragging) {
          meta.value = { ...m, ignored: false, dragging: false };
          return;
        }
        const n = count(m.dir);
        const along = (e.translationX - m.from) * m.dir;
        const v = e.velocityX * m.dir;
        const r = success ? release(m.drag, along, v, n) : { commit: false, open: Math.abs(m.target) > openDistance(n) / 2 };
        settle(r.open ? openDistance(n) : 0, v, m);
        if (r.commit) scheduleOnRN(run, m.dir);
      });
    // The shared values are stable, and the actions are read when they run.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, counts.leading, counts.trailing]);

  // Another row took hold, or the list scrolled: close.
  useAnimatedReaction(
    () => open.value,
    (now) => {
      const m = meta.value;
      if (!shouldClose(now, id) || m.dragging || m.target === 0) return;
      meta.value = { ...m, target: 0, aimTo: 0, aimArmed: false, aimDragging: false };
      x.value = withSpring(0, body, (done) => {
        if (done === true && meta.value.target === 0) scheduleOnRN(setSide, 0);
      });
      expansion.value = withSpring(0, body);
      lift.value = withSpring(0, surface);
    },
  );

  // A row that leaves the list while open (a search typed, a hub update) frees it as it goes.
  useEffect(
    () => () => {
      open.value = closed(open.value, id);
    },
    [open, id],
  );

  const close = () => {
    open.value = null;
  };
  const letGo = () => {
    const m = meta.value;
    if (m.held !== null) meta.value = { ...m, held: null };
  };
  const tap = (run: () => void) => () => {
    // Read once: VoiceOver's activations come without a touch, so a stale one mustn't swallow them.
    const m = meta.value;
    const was = m.held;
    if (was !== null) meta.value = { ...m, held: null };
    if (tapCloses(was)) close();
    else run();
  };

  const card = useAnimatedStyle(() => {
    const m = meta.value;
    return {
      transform: [{ translateX: x.value * m.dir }],
      backgroundColor: interpolateColor(lift.value, [0, 1], [ground, t.lifted]),
      borderRadius: Math.min(CARD_RADIUS, m.height / 2) * Math.min(1, Math.max(0, lift.value)),
    };
  }, [ground, t.lifted]);

  return (
    <GestureDetector gesture={pan}>
      <View
        collapsable={false}
        onTouchStart={() => {
          if (group !== null) group.onRow.current = true;
        }}
        // Every touch on the row lets go of what it held as it ends: a swipe, a hold for the menu, a tap. A later
        // VoiceOver activation, which comes without a pan, mustn't find it and only close. React hands a touch's end
        // to the tap's onPress before onTouchEnd, so the tap has read it by now.
        onTouchEnd={letGo}
        onTouchCancel={letGo}
        onLayout={(e) => {
          const { width, height } = e.nativeEvent.layout;
          const m = meta.value;
          if (m.width !== width || m.height !== height) meta.value = { ...m, width, height };
        }}
      >
        {side === 0 ? null : <AboveMask color={ground} lift={lift} />}
        {actions.slice(0, MOST).map((a, i) => (
          <Circle
            key={a.label}
            action={a}
            index={i}
            count={Math.min(MOST, actions.length)}
            side={side === -1 ? -1 : 1}
            x={x}
            expansion={expansion}
            meta={meta}
            onPress={() => {
              letGo();
              close();
              a.onPress();
            }}
          />
        ))}
        <Animated.View style={[styles.card, card]}>{children(tap, lift)}</Animated.View>
      </View>
    </GestureDetector>
  );
}

/** Masks the row above's separator on the card's top edge as the card lifts, mounted only while this row is swiped. */
function AboveMask({ color, lift }: { color: string; lift: SharedValue<number> }) {
  const above = useAnimatedStyle(() => ({ opacity: lift.value }));
  return <Animated.View pointerEvents="none" style={[styles.above, { backgroundColor: color }, above]} />;
}

const ICON = 20;

/** A circle beside the row, stretched into a capsule when it's the full swipe's; its symbol rides at the row's edge. */
function Circle({
  action,
  index,
  count,
  side,
  x,
  expansion,
  meta,
  onPress,
}: {
  action: SwipeAction;
  index: number;
  count: number;
  side: 1 | -1;
  x: SharedValue<number>;
  expansion: SharedValue<number>;
  meta: SharedValue<SwipeMeta>;
  onPress: () => void;
}) {
  const scale = useSharedValue(0);
  const opacity = useSharedValue(0);
  useAnimatedReaction(
    () => {
      const m = meta.value;
      return { to: m.aimTo, armed: m.aimArmed, dragging: m.aimDragging, width: m.width };
    },
    (a) => {
      const c = circles(a.to, a.armed ? 1 : 0, count, a.width)[index];
      scale.value = withSpring(c?.scale ?? 0, pop);
      opacity.value = withSpring(c?.opacity ?? 0, a.dragging ? fade : body);
    },
  );
  // Read in a derived value of its own: a style tracks only the shared values it reads itself.
  const shape = useDerivedValue(() => {
    const w = meta.value.width;
    const c = circles(x.value, expansion.value, count, w)[index] ?? { center: 0, width: BUTTON };
    return { center: side > 0 ? c.center : w - c.center, w: c.width };
  });
  const anchor = useAnimatedStyle(() => ({ opacity: opacity.value, transform: [{ translateX: shape.value.center - BUTTON / 2 }, { scale: scale.value }] }));
  const start = useAnimatedStyle(() => ({ transform: [{ translateX: (BUTTON - shape.value.w) / 2 }] }));
  const end = useAnimatedStyle(() => ({ transform: [{ translateX: (shape.value.w - BUTTON) / 2 }] }));
  const middle = useAnimatedStyle(() => ({ transform: [{ scaleX: Math.max(0.001, shape.value.w - BUTTON) }] }));
  // Armed, the symbol moves from the capsule's middle to its end by the row, a cap's radius in.
  const icon = useAnimatedStyle(() => {
    const ride = index === 0 ? ((shape.value.w - BUTTON) / 2) * side * Math.min(1, Math.max(0, expansion.value)) : 0;
    return { transform: [{ translateX: ride }] };
  });
  const fill = { backgroundColor: action.color };
  return (
    <Animated.View style={[styles.anchor, anchor]}>
      <Pressable accessibilityRole="button" accessibilityLabel={action.label} onPress={onPress} style={styles.hit}>
        <Animated.View style={[styles.cap, fill, start]} />
        <Animated.View style={[styles.middle, fill, middle]} />
        <Animated.View style={[styles.cap, fill, end]} />
        <Animated.View style={[styles.icon, icon]}>
          <Icon name={action.icon} size={ICON} color="#FFFFFF" weight="medium" />
        </Animated.View>
      </Pressable>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  card: { borderCurve: "continuous", overflow: "hidden" },
  above: { position: "absolute", left: 0, right: 0, top: -StyleSheet.hairlineWidth, height: StyleSheet.hairlineWidth },
  anchor: { position: "absolute", left: 0, top: "50%", marginTop: -BUTTON / 2, width: BUTTON, height: BUTTON },
  hit: { width: BUTTON, height: BUTTON },
  cap: { position: "absolute", left: 0, top: 0, width: BUTTON, height: BUTTON, borderRadius: BUTTON / 2 },
  middle: { position: "absolute", left: BUTTON / 2 - 0.5, top: 0, width: 1, height: BUTTON },
  icon: { position: "absolute", left: 0, top: 0, width: BUTTON, height: BUTTON, alignItems: "center", justifyContent: "center" },
});
