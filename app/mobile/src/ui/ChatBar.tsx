// The glass bar over a chat's thread, and over the inbox's pages from it: Back, the title, and what opens from there.
// With the experimental inbox on and something waiting, its button stands beside Info in one piece of glass: a tray and
// how many wait (inbox.ts). With it off, or nothing waiting, the bar is Back, title and Info.
import type { NativeStackNavigationOptions } from "@react-navigation/native-stack";
import type { ReactNode } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import Animated, { FadeIn, useAnimatedStyle, withTiming } from "react-native-reanimated";
import { inboxLabel } from "../desktop";
import { type, useTheme, type Palette } from "../theme";
import { Symbol } from "../screens/manage/parts";
import { Glass } from "./Glass";
import { haptics } from "./haptics";
import { dur, ease, useReduceMotion } from "./motion";
import { useFontScale } from "./pane";

/** The bar's height under the status bar, and its glass buttons', as iOS 26's own (Messages' are 44). */
export const BAR = 54;
export const BAR_BUTTON = 44;
/**
 * Where the bar stands on a window with no top inset (the iPhone Duo unfolded): its buttons' middle 48 pt down, as the
 * native bars' there (measured).
 */
export const BAR_TOP_BARE = 26;

/** The inbox's button: how many wait, and what opens it. None while nothing does, or the person has the inbox off. */
export interface BarInbox {
  readonly count: number;
  readonly open: () => void;
}

const TRAY = 22;
const GAP = 5;
const MOST = 99;
const countText = (count: number): string => (count > MOST ? `${String(MOST)}+` : String(count));
/** The tray's side of the pill: SF's tabular semibold digit at 17 is 10.8 wide. */
const trayWidth = (count: number, scale: number): number => 14 + TRAY + GAP + Math.ceil(countText(count).length * 10.8 * scale) + 4;

/**
 * iOS's bar over the thread: glass back and Info buttons either side of the title, as the stack's own.
 * No `onBack` beside the list (src/split.ts), where the chat has nothing behind it: its room stays, the title centred;
 * no `onInfo` on a page that has none, the same. Not in the Duo's side-strip poses, where iOS's own bar holds them
 * (stripBar).
 */
export function ChatBar({ top, onBack, listButton, onInfo, inbox, children }: { top: number; onBack: (() => void) | undefined; listButton?: ReactNode; onInfo?: () => void; inbox?: BarInbox | undefined; children: ReactNode }) {
  const scale = Math.min(useFontScale(), 1.3);
  const back = listButton !== undefined ? listButton : onBack === undefined ? <View style={styles.button} /> : <BarButton label="Back" symbol="chevron.left" onPress={onBack} />;
  if (inbox === undefined || inbox.count === 0 || onInfo === undefined)
    return (
      <View style={[styles.bar, { top }]} pointerEvents="box-none">
        {back}
        {children}
        {onInfo === undefined ? <View style={styles.button} /> : <BarButton label="Info" symbol="info.circle" onPress={onInfo} />}
      </View>
    );
  // The title stays centred while both sides have room, then gives way to the wider one.
  const wide = trayWidth(inbox.count, scale) + BAR_BUTTON;
  return (
    <View style={[styles.bar, { top }]} pointerEvents="box-none">
      <View style={[styles.side, { minWidth: BAR_BUTTON }]} pointerEvents="box-none">
        {back}
      </View>
      {children}
      <View style={[styles.side, styles.right, { minWidth: wide }]} pointerEvents="box-none">
        <InboxPill inbox={inbox} width={wide} onInfo={onInfo} />
      </View>
    </View>
  );
}

/** The tray and its number beside Info, in one capsule of glass that grows out of Info's as the first question comes. */
function InboxPill({ inbox, width, onInfo }: { inbox: BarInbox; width: number; onInfo: () => void }) {
  const t = useTheme();
  const reduce = useReduceMotion();
  const grown = useAnimatedStyle(() => ({ width: withTiming(width, { duration: reduce ? 0 : dur.base, easing: ease.snap }) }), [width, reduce]);
  return (
    <Animated.View style={[styles.pill, grown]}>
      <Glass interactive style={StyleSheet.absoluteFill} />
      <Animated.View {...(reduce ? {} : { entering: FadeIn.duration(dur.base) })} style={[styles.tray, { width: width - BAR_BUTTON }]}>
        <TrayButton inbox={inbox} color={t.label} style={styles.trayHit} />
      </Animated.View>
      <Pressable accessibilityRole="button" accessibilityLabel="Info" style={({ pressed }) => [styles.info, pressed && styles.pressed]} onPress={onInfo}>
        <Symbol ios="info.circle" android="info" size={26} color={t.label} />
      </Pressable>
    </Animated.View>
  );
}

/** The tray and its number: in the glass on iOS, in the stack's own bar on Android. */
export function TrayButton({ inbox, color, style }: { inbox: BarInbox; color: string; style?: object }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={inboxLabel(inbox.count)}
      accessibilityHint="Opens what waits for you"
      hitSlop={6}
      style={({ pressed }) => [styles.trayRow, style, pressed && styles.pressed]}
      onPress={() => {
        haptics.tap();
        inbox.open();
      }}
    >
      <Symbol ios="tray" android="inbox" size={TRAY} color={color} />
      <Text style={[type.headline, styles.count, { color }]} maxFontSizeMultiplier={1.3} numberOfLines={1}>
        {countText(inbox.count)}
      </Text>
    </Pressable>
  );
}

/**
 * The chat's bar in the Duo's side-strip poses: iOS's own, see-through over the thread, the title capsule in it, its
 * Back and an Info button (`onInfo`; none beside the list), which iOS stands in the strip under the status, the inbox's
 * with its number on it above. Beside the list, App.tsx hides its Back.
 */
export const stripBar = (t: Palette, headerTitle: () => ReactNode, onInfo: (() => void) | undefined, inbox?: BarInbox, managedByStripSync = false): NativeStackNavigationOptions => ({
  headerShown: true,
  headerTransparent: true,
  headerShadowVisible: false,
  headerTintColor: t.label,
  headerBackButtonDisplayMode: "minimal",
  headerTitle,
  ...(managedByStripSync ? {} : {
    unstable_headerLeftItems: () => [],
    unstable_headerRightItems: () => stripItems(t, onInfo, inbox),
  }),
});

export const stripItems = (t: Palette, onInfo: (() => void) | undefined, inbox?: BarInbox) => [
    ...(inbox === undefined || inbox.count === 0
      ? []
      : [
          {
            type: "button" as const,
            label: inboxLabel(inbox.count),
            icon: { type: "sfSymbol" as const, name: "tray" as const },
            accessibilityLabel: inboxLabel(inbox.count),
            badge: { value: countText(inbox.count), style: { backgroundColor: t.accentFill, color: t.onAccent } },
            onPress: inbox.open,
          },
        ]),
    ...(onInfo === undefined ? [] : [{ type: "button" as const, label: "Info", icon: { type: "sfSymbol" as const, name: "info.circle" as const }, accessibilityLabel: "Info", onPress: onInfo }]),
  ];

/** One of the bar's glass buttons. */
function BarButton({ label, symbol, onPress }: { label: string; symbol: "chevron.left" | "info.circle"; onPress: () => void }) {
  const t = useTheme();
  return (
    <Glass interactive style={styles.button}>
      <Pressable accessibilityRole="button" accessibilityLabel={label} style={styles.hit} onPress={onPress}>
        <Symbol ios={symbol} android={symbol === "info.circle" ? "info" : "arrow_back"} size={symbol === "info.circle" ? 26 : 24} color={t.label} />
      </Pressable>
    </Glass>
  );
}

const styles = StyleSheet.create({
  bar: { position: "absolute", left: 12, right: 12, height: BAR_BUTTON, flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginTop: 22 - BAR_BUTTON / 2 },
  button: { width: BAR_BUTTON, height: BAR_BUTTON, borderRadius: BAR_BUTTON / 2 },
  hit: { flex: 1, alignItems: "center", justifyContent: "center" },
  side: { flexGrow: 1, flexShrink: 1, flexBasis: 0, flexDirection: "row" },
  right: { justifyContent: "flex-end" },
  pill: { height: BAR_BUTTON, borderRadius: BAR_BUTTON / 2, flexDirection: "row", justifyContent: "flex-end", overflow: "hidden" },
  tray: { height: BAR_BUTTON },
  trayHit: { height: BAR_BUTTON, paddingLeft: 14 },
  trayRow: { flexDirection: "row", alignItems: "center", gap: GAP },
  count: { fontVariant: ["tabular-nums"] },
  info: { width: BAR_BUTTON, height: BAR_BUTTON, alignItems: "center", justifyContent: "center" },
  pressed: { opacity: 0.6 },
});
