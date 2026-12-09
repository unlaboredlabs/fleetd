// A floating bar over a list's edge, with a native progressive blur (modules/context-menu's FleetdEdgeEffect)
// behind it on iOS: messages scrolling beneath the bar blur and soften progressively toward the screen edge,
// keeping the status bar and floating glass capsules crisp with no solid band. `Native` is a leaf view (no
// React children) layered behind `fallback` and `children` in a plain View so Fabric child mount/unmount indices
// stay exact across screen dismissal and iPhone Duo strip-pose changes. `fallback`, the eased tint fade, layers
// over the blur to preserve status-bar contrast and serves Android / Reduce Transparency.
import { requireNativeView } from "expo";
import type { ComponentType, ReactNode } from "react";
import { Platform, StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import { EDGE_TAIL } from "./edgeFade";

interface NativeProps {
  readonly side: "top" | "bottom";
  readonly tail: number;
  readonly pointerEvents?: "none";
  readonly style?: StyleProp<ViewStyle>;
}

const Native: ComponentType<NativeProps> | null = Platform.OS === "ios" ? requireNativeView<NativeProps>("FleetdEdgeEffect") : null;

export function EdgeEffect({
  side,
  tail = EDGE_TAIL,
  style,
  fallback,
  children,
}: {
  /** Which edge of the screen the bar hugs ("top" for the header islands, "bottom" for the composer). */
  side: "top" | "bottom";
  /** Extra points the progressive blur feathers past the bar into the thread. */
  tail?: number;
  style?: StyleProp<ViewStyle>;
  fallback?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <View style={style} pointerEvents="box-none">
      {Native === null ? null : <Native side={side} tail={tail} style={StyleSheet.absoluteFill} pointerEvents="none" />}
      {fallback}
      {children}
    </View>
  );
}
