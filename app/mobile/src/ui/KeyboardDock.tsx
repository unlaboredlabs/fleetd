// What rides on the keyboard, a chat's composer or a page's button: up by the keyboard's height, less `lift`, the home
// indicator's inset the keyboard covers, which the dock keeps clear of while the keyboard is down. Taken from the
// keyboard's height alone: KeyboardStickyView's offset follows the keyboard's progress, which a fold of the iPhone Duo
// left at 1 with the keyboard down, so the composer sat `lift` low over the home indicator until the keyboard opened.
import type { ReactNode } from "react";
import type { StyleProp, ViewProps, ViewStyle } from "react-native";
import { useReanimatedKeyboardAnimation } from "react-native-keyboard-controller";
import Animated, { useAnimatedStyle } from "react-native-reanimated";
import { dockShift } from "./dockShift";

export function KeyboardDock({ lift, style, children, pointerEvents }: { lift: number; style?: StyleProp<ViewStyle>; children: ReactNode; pointerEvents?: ViewProps["pointerEvents"] }) {
  const { height } = useReanimatedKeyboardAnimation();
  const ride = useAnimatedStyle(() => ({ transform: [{ translateY: dockShift(height.value, lift) }] }), [lift]);
  return (
    <Animated.View style={[style, ride]} pointerEvents={pointerEvents}>
      {children}
    </Animated.View>
  );
}
