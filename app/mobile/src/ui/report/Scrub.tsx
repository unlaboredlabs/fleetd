// A plot's touch layer, the phone's hover: a tap reads out the mark under the finger, and a sideways drag runs the
// readout along the plot (the crosshair follows it). An up-or-down swipe still scrolls the report: the drag only takes
// the touch once it has moved more sideways than up or down. Lifting the finger keeps the readout; a tap outside any
// mark, or on the same spot again, puts it away.
import type { ReactNode } from "react";
import { View, type StyleProp, type ViewStyle } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";

const SLOP = 8;

export function Scrub({ onPoint, onTap, style, children }: { onPoint: (x: number, y: number) => void; onTap: (x: number, y: number) => void; style?: StyleProp<ViewStyle>; children: ReactNode }) {
  const pan = Gesture.Pan()
    .runOnJS(true)
    .activeOffsetX([-SLOP, SLOP])
    .failOffsetY([-SLOP, SLOP])
    .onStart((e) => onPoint(e.x, e.y))
    .onUpdate((e) => onPoint(e.x, e.y));
  const tap = Gesture.Tap()
    .runOnJS(true)
    .maxDistance(SLOP)
    .onEnd((e, ok) => {
      if (ok) onTap(e.x, e.y);
    });
  return (
    <GestureDetector gesture={Gesture.Exclusive(pan, tap)}>
      <View style={style} collapsable={false}>
        {children}
      </View>
    </GestureDetector>
  );
}
