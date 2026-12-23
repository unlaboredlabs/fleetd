// The light that passes through the working row's words (screens/WakeRow.tsx), the desktop's own (its
// screens/chat/Shimmer.tsx), and the one soft shimmer in the app. The words are drawn once, in full voice, under a thin
// veil of the thread's own colour that quiets them to the row's grey; the light is a soft-edged gap in the veil that
// slides across, on the UI thread. Between lights nothing runs. No light starts while you type, off screen or behind
// another screen; with Reduce Motion the words are plain grey.
import { useIsFocused } from "@react-navigation/native";
import { LinearGradient } from "expo-linear-gradient";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { AppState, StyleSheet, Text, View } from "react-native";
import Animated, { cancelAnimation, Easing, useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import { FPS, pass, SPEED, typing, VEIL, VEIL_LEFT, veil } from "../shimmer";
import { type, useTheme } from "../theme";
import { useReduceMotion } from "./motion";

/** How far a step of the light goes. */
const STEP = SPEED / FPS;

/** `still`: pressed, say, where what is behind the words isn't the thread. */
export function Shimmer({ still = false, children }: { still?: boolean; children: ReactNode }) {
  const t = useTheme();
  const reduce = useReduceMotion();
  const plain = still || reduce;
  return (
    <View style={styles.box}>
      <Text style={[type.subhead, { color: plain ? t.quiet : t.label }]} numberOfLines={1}>
        {children}
      </Text>
      {plain ? null : <Veil />}
    </View>
  );
}

function Veil() {
  const t = useTheme();
  const focused = useIsFocused();
  const [width, setWidth] = useState(0);
  const x = useSharedValue(0);
  useEffect(() => {
    if (!focused) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let first = true;
    const tick = () => {
      const p = pass(width, Date.now());
      if ("from" in p && AppState.currentState === "active" && !typing()) {
        x.value = p.from;
        x.value = withTiming(p.to, { duration: p.ms, easing: Easing.linear });
      } else if (first) x.value = 0;
      first = false;
      timer = setTimeout(tick, p.next + 1);
    };
    tick();
    return () => {
      clearTimeout(timer);
      cancelAnimation(x);
    };
  }, [focused, width, x]);
  const slide = useAnimatedStyle(() => ({ transform: [{ translateX: Math.round(x.value / STEP) * STEP }] }));
  const { colors, locations } = useMemo(() => veil(t.label, t.quiet, t.thread), [t]);
  return (
    <View style={styles.glass} pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants" onLayout={(e) => setWidth(e.nativeEvent.layout.width)}>
      <Animated.View style={[styles.veil, slide]}>
        <LinearGradient colors={colors} locations={locations} start={{ x: 0, y: 0 }} end={{ x: 1, y: 0 }} style={StyleSheet.absoluteFill} />
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  box: { flexShrink: 1 },
  glass: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0, overflow: "hidden" },
  veil: { position: "absolute", top: 0, bottom: 0, left: VEIL_LEFT, width: VEIL },
});
