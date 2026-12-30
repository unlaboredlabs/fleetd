// What the inbox's two pages share with the chat they open from: the room its bar takes, and the bar itself, a glass Back
// and the page's name in a capsule of glass over what scrolls under it (ui/ChatBar.tsx). In the Duo's side-strip poses
// iOS's own bar holds them, and Android's stack draws its own.
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import { LinearGradient } from "expo-linear-gradient";
import { useLayoutEffect, useMemo } from "react";
import { Platform, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { RootParams } from "../../hubContext";
import { space, type, useTheme } from "../../theme";
import { BAR, BAR_TOP_BARE, ChatBar, stripBar } from "../../ui/ChatBar";
import { EdgeEffect } from "../../ui/EdgeEffect";
import { EDGE_TAIL, topEdgeFade } from "../../ui/edgeFade";
import { Glass } from "../../ui/Glass";
import { usePaneWidth, useStrip } from "../../ui/pane";

export function usePage(navigation: Pick<NativeStackNavigationProp<RootParams>, "setOptions"> | undefined, title: string) {
  const t = useTheme();
  const insets = useSafeAreaInsets();
  const strip = useStrip();
  const inStrip = navigation !== undefined && strip !== undefined;
  const barTop = insets.top > 0 ? insets.top : BAR_TOP_BARE;
  useLayoutEffect(() => {
    if (navigation === undefined) return;
    if (Platform.OS !== "ios") navigation.setOptions({ title });
    else navigation.setOptions(inStrip ? stripBar(t, () => <Name title={title} />, undefined) : { headerShown: false });
  }, [navigation, inStrip, t, title]);
  return { inStrip, left: strip?.left ?? 0, right: strip?.right ?? 0, barTop, top: Platform.OS === "ios" || navigation === undefined ? barTop + BAR : 0, beside: navigation === undefined, bottomInset: insets.bottom, insetTop: insets.top } as const;
}

export function PageBar({ title, page, onBack }: { title: string; page: ReturnType<typeof usePage>; onBack: (() => void) | undefined }) {
  const t = useTheme();
  const fade = useMemo(() => topEdgeFade(t.thread, page.top, page.insetTop), [t.thread, page.top, page.insetTop]);
  if (Platform.OS !== "ios" && !page.beside) return null;
  return (
    <EdgeEffect
      side="top"
      tail={EDGE_TAIL}
      bleedLeft={page.left}
      bleedRight={page.right}
      style={[styles.edge, { height: page.top }]}
      fallback={<LinearGradient pointerEvents="none" colors={fade.colors} locations={fade.locations} style={[styles.edge, { height: fade.height }]} />}
    >
      {page.inStrip ? null : (
        <ChatBar top={page.barTop} onBack={onBack}>
          <Name title={title} />
        </ChatBar>
      )}
    </EdgeEffect>
  );
}

/** As wide as the page has room for between its bar's two sides: a job's name is longer than a bot's. */
function Name({ title }: { title: string }) {
  const t = useTheme();
  const room = usePaneWidth() - 2 * SIDE;
  return (
    <Glass style={[styles.name, { maxWidth: room }]}>
      <View style={styles.nameRoom} accessible accessibilityRole="header" accessibilityLabel={title}>
        <Text style={[type.headline, { color: t.label }]} numberOfLines={1} maxFontSizeMultiplier={1.3}>
          {title}
        </Text>
      </View>
    </Glass>
  );
}

/** A glass button and the space on both sides of it. */
const SIDE = 12 + 44 + 12;

const styles = StyleSheet.create({
  edge: { position: "absolute", top: 0, left: 0, right: 0 },
  name: { height: 44, borderRadius: 44 / 2, borderCurve: "continuous", flexShrink: 1 },
  nameRoom: { flex: 1, justifyContent: "center", paddingHorizontal: space.lg + 2 },
});
