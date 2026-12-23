import { LinearGradient } from "expo-linear-gradient";
import { memo, useLayoutEffect, useMemo, type ReactNode } from "react";
import { Platform, StyleSheet, View } from "react-native";
import Animated, { useAnimatedStyle, useDerivedValue, useSharedValue, withSpring, type SharedValue } from "react-native-reanimated";
import { flatOf, type Body, type Pose } from "../desktop";
import { androidPlane, plane, projection, type Projection } from "./deviceProjection";
import { shape } from "../theme";

const ANDROID = Platform.OS === "android";
const SHADOW_MARGIN = 24;
const FOLD_SPRING = { damping: 30, stiffness: 180, mass: 1 } as const;
const PROFILE = [0.44, 0.72, 0.71, 0.69, 0.69, 0.7, 0.76, 0.94];
const LEAF = [0.46, 0.73, 0.69, 0.96];

function metal(color: number, light: number) {
  const channels = [(color >> 16) & 255, (color >> 8) & 255, color & 255];
  return `rgb(${channels.map((channel) => Math.min(255, Math.round(channel * light))).join(",")})`;
}

function corners(radii: readonly number[], inset = 0) {
  const radius = (index: number) => Math.max(0, (radii[index] ?? 0) - inset);
  return { borderTopLeftRadius: radius(0), borderTopRightRadius: radius(1), borderBottomRightRadius: radius(2), borderBottomLeftRadius: radius(3) };
}

export const DeviceFrame = memo(function DeviceFrame({ body, pose, size, three, folds, yaw, pitch, screen }: {
  body: Body;
  pose: Pose;
  size: { width: number; height: number };
  three: boolean;
  folds: boolean;
  yaw: SharedValue<number>;
  pitch: SharedValue<number>;
  screen: ReactNode;
}) {
  const { width, height } = size;
  const frame = flatOf(body, pose);
  const split = three ? frame.crease : undefined;
  const depth = frame.depth * width;
  const turn = split && folds ? (180 - pose.hinge) / 2 : 0;
  const hinge = useSharedValue(turn);
  useLayoutEffect(() => {
    hinge.value = folds ? withSpring(turn, FOLD_SPRING) : 0;
  }, [folds, hinge, turn]);
  const view = useDerivedValue(() => {
    const inspect = three && folds;
    return projection(width, height, depth, split, inspect ? yaw.value : 0, inspect ? pitch.value : 0, inspect && split ? hinge.value : 0, ANDROID);
  });
  const tint = body.finish.frame;
  const rail = useMemo(() => (split ? LEAF : PROFILE).map((light, index) => metal(tint, pose.panel === "cover" && index === 4 ? 0.15 : light)), [split, tint, pose.panel]);
  const rim = useMemo(() => [metal(tint, 0.49), metal(tint, 1.28), metal(tint, 0.68), metal(tint, 0.99), metal(tint, 0.43), metal(tint, 1.2), metal(tint, 0.59)] as const, [tint]);
  const bezel = three ? frame.bezelX * width : 0;
  const edge = Math.min(bezel / 2, Math.max(1, depth * 0.066));
  const showWidth = width - 2 * bezel;
  const showHeight = height - 2 * bezel;
  const outer = three ? frame.outer.map((radius) => radius * width) : [];
  const inner = three ? frame.inner.map((radius) => radius * width) : [];
  const buttons = three && body.kind === "phone" && (body.form === "iphone" || body.form === "plain");
  const island = three && frame.island;
  const lens = three && frame.lens;
  const duo = body.kind === "duo";
  const leaves = duo ? [true, false] : [true];
  return (
    <View style={{ width, height }}>
      {three ? rail.flatMap((backgroundColor, index) => leaves.map((first) => (
        <Plane key={`${index}-${first}`} view={view} first={first} size={size} duo={duo} depth={depth * (1 - index / rail.length)}>
          <View style={[styles.layer, corners(outer), { backgroundColor }, index === 0 && styles.shadow]} />
          {buttons && index === 4 ? <Keys width={width} height={height} roll={pose.roll} scale={depth / body.depth} /> : null}
        </Plane>
      ))) : null}
      {leaves.map((first) => (
        <Plane key={String(first)} view={view} first={first} size={size} duo={duo} depth={0}>
          <View style={[styles.layer, styles.clip, corners(outer), { backgroundColor: metal(tint, 1) }]}>
            {three ? (
              <LinearGradient
                colors={rim}
                start={{ x: 0.14, y: 0 }} end={{ x: 0.86, y: 1 }} style={StyleSheet.absoluteFill}
              />
            ) : null}
            <View style={[styles.glass, { inset: edge }, corners(outer, edge)]} />
            <View style={[styles.glass, styles.clip, { inset: bezel }, corners(inner)]}>
              <View collapsable={false} style={StyleSheet.absoluteFill}>{screen}</View>
              {island ? <View pointerEvents="none" style={[styles.camera, { left: showWidth * island.left, top: showHeight * island.top, width: showWidth * island.width, height: showHeight * island.height }]} /> : null}
            </View>
            {lens ? <View pointerEvents="none" style={[styles.camera, { left: width * lens.left, top: height * lens.top, width: width * lens.width, height: height * lens.height }]} /> : null}
          </View>
        </Plane>
      ))}
    </View>
  );
});

/** Duo mask worklet: only mounted for foldable Duo planes so single-screen phones avoid mounting 9 unused worklets. */
function DuoMask({ view, first, size, children }: {
  view: SharedValue<Projection>;
  first: boolean;
  size: { width: number; height: number };
  children: ReactNode;
}) {
  const mask = useAnimatedStyle(() => ({
    left: !first && view.value.split === "down" ? "50%" : -SHADOW_MARGIN,
    right: first && view.value.split === "down" ? "50%" : -SHADOW_MARGIN,
    top: !first && view.value.split === "across" ? "50%" : -SHADOW_MARGIN,
    bottom: first && view.value.split === "across" ? "50%" : -SHADOW_MARGIN,
    opacity: first || view.value.split ? 1 : 0,
  } as const));
  return (
    <Animated.View style={[styles.mask, mask]}>
      <View style={[size, first ? styles.start : styles.end]}>{children}</View>
    </Animated.View>
  );
}

/** Android inner rotation worklet: never mounted on iOS so iOS saves 9-10 unused worklets per 3D device. */
function AndroidInner({ view, first, depth, children }: {
  view: SharedValue<Projection>;
  first: boolean;
  depth: number;
  children: ReactNode;
}) {
  const inner = useAnimatedStyle(() => ({
    transform: [{ rotate: `${androidPlane(view.value, first, depth).innerRotate}rad` }],
  }));
  return <Animated.View style={[StyleSheet.absoluteFill, inner]}>{children}</Animated.View>;
}

function Plane({ view, first, duo, size, depth, children }: {
  view: SharedValue<Projection>;
  first: boolean;
  duo: boolean;
  size: { width: number; height: number };
  depth: number;
  children: ReactNode;
}) {
  const moved = useAnimatedStyle(() => {
    if (!ANDROID) return { transform: [{ matrix: plane(view.value, first, depth) }] };
    const { translateX, translateY, rotate, scaleX, scaleY } = androidPlane(view.value, first, depth);
    return { transform: [{ translateX }, { translateY }, { rotate: `${rotate}rad` }, { scaleX }, { scaleY }] };
  });
  const face = duo ? <DuoMask view={view} first={first} size={size}>{children}</DuoMask> : children;
  return (
    <Animated.View pointerEvents={depth ? "none" : "auto"} style={[StyleSheet.absoluteFill, moved]}>
      {ANDROID ? <AndroidInner view={view} first={first} depth={depth}>{face}</AndroidInner> : face}
    </Animated.View>
  );
}

function Keys({ width, height, roll, scale }: { width: number; height: number; roll: number; scale: number }) {
  const sideways = Math.abs(roll) === 90;
  const length = sideways ? width : height;
  const breadth = sideways ? height : width;
  return (
    <View style={{ position: "absolute", width: breadth, height: length, left: (width - breadth) / 2, top: (height - length) / 2, transform: [{ rotate: `${String(-roll)}deg` }] }}>
      {([[0.24, 7], [0.33, 11], [0.42, 11], [0.36, 17]] as const).map(([at, size], index) => (
        <View key={index} style={[styles.key, { width: scale, height: size * scale, top: at * length - size * scale / 2 }, index === 3 ? { right: -0.6 * scale } : { left: -0.6 * scale }]} />
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  mask: { position: "absolute", overflow: "hidden" },
  start: { position: "absolute", left: SHADOW_MARGIN, top: SHADOW_MARGIN },
  end: { position: "absolute", right: SHADOW_MARGIN, bottom: SHADOW_MARGIN },
  layer: { ...StyleSheet.absoluteFill, borderCurve: "continuous" },
  shadow: { boxShadow: "0 6px 14px #151b2529, 0 1px 3px #11162233" },
  clip: { overflow: "hidden" },
  glass: { position: "absolute", backgroundColor: "#090a0d", borderCurve: "continuous" },
  camera: { position: "absolute", borderRadius: shape.pill, backgroundColor: "#020304" },
  key: { position: "absolute", backgroundColor: "#959aa1", borderRadius: shape.pill, borderWidth: StyleSheet.hairlineWidth, borderColor: "#4e545d" },
});
