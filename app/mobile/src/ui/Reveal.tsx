// Messages' times: drag the thread left and each message's time comes in at its right, your bubbles sliding over to
// make room while the other side's keep their place; let go and it all goes back. The drag runs on the UI thread. It
// starts only leftward and away from the screen's left edge, so iOS's swipe back from that edge stays iOS's, and a
// mostly vertical drag stays the thread's scroll. The time column is as wide as the times at the person's text size.
// The reply a turn ended with has how long the turn took under its time: there is no room for it beside a bubble, and
// in the row it would move the thread as the turn ends.
import { createContext, useContext, useMemo, useState, type ReactNode } from "react";
import { StyleSheet, Text, View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, { runOnJS, useAnimatedStyle, useSharedValue, withTiming, type SharedValue } from "react-native-reanimated";
import { revealOf, revealWidth, TIME_SCALE, timeColumn, timeLine } from "../reveal";
import { type, useTheme } from "../theme";
import { quick } from "./motion";
import { useFontScale } from "./pane";

/** The screen's left edge, kept for iOS's swipe back. */
const EDGE = 24;

interface Area {
  readonly shown: SharedValue<number>;
  readonly margin: number;
  readonly width: number;
  readonly active: boolean;
}

const Shown = createContext<Area | null>(null);

/** The thread's area, its rows `margin` in from the screen's sides: a leftward drag anywhere but the left edge shows the times. */
export function RevealArea({ margin, children }: { margin: number; children: ReactNode }) {
  const shown = useSharedValue(0);
  // Where the drag was when it took hold, 10 pt in: the thread moves from there.
  const from = useSharedValue(0);
  const [active, setActive] = useState(false);
  const width = revealWidth(useFontScale());
  const pan = useMemo(
    () =>
      Gesture.Pan()
        .activeOffsetX(-10)
        .failOffsetY([-10, 10])
        .hitSlop({ left: -EDGE })
        .onStart((e) => {
          from.value = e.translationX;
          runOnJS(setActive)(true);
        })
        .onUpdate((e) => {
          shown.value = revealOf(e.translationX, from.value, width);
        })
        .onFinalize(() => {
          shown.value = withTiming(0, quick, (finished) => {
            if (finished) runOnJS(setActive)(false);
          });
        }),
    [shown, from, width],
  );
  const area = useMemo((): Area => ({ shown, margin, width, active }), [shown, margin, width, active]);
  return (
    <Shown.Provider value={area}>
      <GestureDetector gesture={pan}>
        <View style={styles.fill}>{children}</View>
      </GestureDetector>
    </Shown.Provider>
  );
}

/**
 * A message's row: its time waits past the screen's right edge; yours slides left with it, theirs stays. `worked`: how
 * long the turn it ended took ("4m 12s"), under the time.
 * While no leftward drag is active (99.9% of open/scroll/stream), renders zero extra Animated.Views or offscreen Text
 * nodes; on drag start (when shown === 0) mounts the animated time rail so every visible row glides smoothly on the UI thread.
 */
export function Revealed({ mine, time, worked, children }: { mine: boolean; time: string; worked?: string | undefined; children: ReactNode }) {
  const area = useContext(Shown);
  if (!mine) {
    return (
      <View>
        {children}
        {area !== null && area.active ? <TimeRail area={area} time={time} worked={worked} /> : null}
      </View>
    );
  }
  return (
    <MineRevealed area={area} time={time} worked={worked}>
      {children}
    </MineRevealed>
  );
}

function MineRevealed({ area, time, worked, children }: { area: Area | null; time: string; worked?: string | undefined; children: ReactNode }) {
  const shown = area?.shown;
  const slide = useAnimatedStyle(() => ({ transform: [{ translateX: -(shown?.value ?? 0) }] }));
  return (
    <View>
      <Animated.View style={slide}>{children}</Animated.View>
      {area !== null && area.active ? <TimeRail area={area} time={time} worked={worked} /> : null}
    </View>
  );
}

function TimeRail({ area, time, worked }: { area: Area; time: string; worked?: string | undefined }) {
  const t = useTheme();
  const shown = area.shown;
  const slide = useAnimatedStyle(() => ({ transform: [{ translateX: -shown.value }] }));
  return (
    <Animated.View style={[timeColumn(area.margin, area.width), slide]} pointerEvents="none" accessible={false} importantForAccessibility="no-hide-descendants">
      <Text style={[type.caption, styles.timeText, { color: t.secondary }]} maxFontSizeMultiplier={TIME_SCALE} numberOfLines={1}>
        {time}
      </Text>
      {worked === undefined ? null : (
        <Text style={[type.caption, styles.timeText, { color: t.tertiary }]} maxFontSizeMultiplier={TIME_SCALE} numberOfLines={1}>
          {worked}
        </Text>
      )}
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  timeText: { ...timeLine, fontVariant: ["tabular-nums"] },
});
