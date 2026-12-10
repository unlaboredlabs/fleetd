// A floating bar over a list's edge, with iOS 26+'s native progressive scroll-edge blur
// (modules/context-menu's FleetdEdgeEffect) behind it: messages scrolling beneath the bar blur and
// fade smoothly toward the screen edge, matching Messages and Mail without stacking an extra fade
// layer on top. `Native` is a leaf view (no React children) layered behind `children` in a plain
// View so Fabric child mount/unmount indices stay exact across screen dismissal and iPhone Duo
// strip-pose changes. `bleedLeft` / `bleedRight` extend the backdrop full-width across the Duo's
// side strip or landscape safe areas while keeping bar children inset from the strip. `fallback`
// serves older iOS (< 26) and Android.
import { requireNativeView, requireOptionalNativeModule } from "expo";
import type { ComponentType, ReactNode } from "react";
import { Platform, StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import { edgeBackdropBleed } from "./edgeFade";

interface NativeProps {
  readonly side: "top" | "bottom";
  readonly tail: number;
  readonly pointerEvents?: "none";
  readonly style?: StyleProp<ViewStyle>;
}

const nativeModule = Platform.OS === "ios" ? requireOptionalNativeModule<{ readonly supported?: boolean }>("FleetdEdgeEffect") : null;
const nativeSupported = nativeModule?.supported === true;
const Native: ComponentType<NativeProps> | null = nativeSupported ? requireNativeView<NativeProps>("FleetdEdgeEffect") : null;

export function EdgeEffect({
  side,
  tail = 0,
  bleedLeft = 0,
  bleedRight = 0,
  style,
  fallback,
  children,
}: {
  /** Which edge of the screen the bar hugs ("top" for the header islands, "bottom" for the composer). */
  side: "top" | "bottom";
  /** Extra points the progressive blur reaches past the bar into the thread. */
  tail?: number;
  /** Extra width to extend the backdrop past the left edge (e.g. side strip / landscape safe area). */
  bleedLeft?: number;
  /** Extra width to extend the backdrop past the right edge (e.g. side strip / landscape safe area). */
  bleedRight?: number;
  style?: StyleProp<ViewStyle>;
  fallback?: ReactNode;
  children?: ReactNode;
}) {
  const bleed = edgeBackdropBleed(bleedLeft, bleedRight);
  const fullBleed = bleed.left !== 0 || bleed.right !== 0;
  const backdrop = fullBleed ? { position: "absolute" as const, top: 0, bottom: 0, left: bleed.left, right: bleed.right } : StyleSheet.absoluteFill;
  return (
    <View style={style} pointerEvents="box-none">
      {Native === null ? (
        fallback === undefined || fallback === null ? null : !fullBleed ? (
          fallback
        ) : (
          <View pointerEvents="none" style={backdrop}>
            {fallback}
          </View>
        )
      ) : (
        <Native side={side} tail={tail} style={backdrop} pointerEvents="none" />
      )}
      {children}
    </View>
  );
}
