// A text between two bots' leads (project_message), shown the same way whether sent or received: a compact hairline
// row with both bots' avatars and direction ("Engineering → Project Orvo"), a quiet two-line preview and its time,
// clearly apart from speech bubbles addressed to you. Tapping expands it in place to the full formatted message.
import * as Clipboard from "expo-clipboard";
import { useEffect, useState, type ReactNode } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import Animated, { FadeIn, useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import { bubble as metrics } from "../bubble";
import { bubbleTime, fullTime, relayEndpoints, relayPreview } from "../chatView";
import { botNamed, type ChatItem } from "../desktop";
import { useHub } from "../hubContext";
import { spokenText } from "../spoken";
import type { Key } from "../store";
import { space, type, useTheme } from "../theme";
import { useNow } from "./time";
import { Avatar, type Pictured } from "../ui/Avatar";
import { haptics } from "../ui/haptics";
import { HoldMenu } from "../ui/HoldMenu";
import { Icon } from "../ui/Icon";
import { Markdown } from "../ui/Markdown";
import type { MenuItem } from "../ui/Menu";
import { dur, ease, PRESSED_OPACITY, quick, useReduceMotion } from "../ui/motion";
import { LinkedReports } from "./artifacts/ArtifactCard";

/** The bot avatar beside each name in the route header (matches desktop's 16 px). */
export const RELAY_AVATAR = 16;

/** Small corners, clearly distinct from speech bubbles' 18 pt radius. */
const RELAY_RADIUS = 10;

/** Expanded state that survives inverted-list recycling while the app runs. */
const opened = new Set<string>();

/** Two bots and the direction between them: `[avatar] From → [avatar] To`. Shared with bot mentions. */
export function BotRoute({
  from,
  to,
  fromBot,
  toBot,
}: {
  from: string;
  to: string;
  fromBot?: Pictured | undefined;
  toBot?: Pictured | undefined;
}) {
  const t = useTheme();
  return (
    <View style={styles.route}>
      <View style={styles.end}>
        <Avatar name={from} size={RELAY_AVATAR} picture={fromBot} />
        <Text style={[type.footnote, styles.name, { color: t.label }]} numberOfLines={1} maxFontSizeMultiplier={1.4}>
          {from}
        </Text>
      </View>
      <Icon name="arrowRight" size={12} color={t.secondary} />
      <View style={styles.end}>
        <Avatar name={to} size={RELAY_AVATAR} picture={toBot} />
        <Text style={[type.footnote, styles.name, { color: t.label }]} numberOfLines={1} maxFontSizeMultiplier={1.4}>
          {to}
        </Text>
      </View>
    </View>
  );
}

export function BotRelayRow({
  item,
  chatKey,
  title,
  afterRelay,
  more,
  onSelectText,
  onOpenArtifact,
  media,
}: {
  item: ChatItem;
  chatKey: Key;
  title: string;
  /** True when the message right before this one was also a bot-to-bot relay, so consecutive relays stack tightly. */
  afterRelay: boolean;
  /** Pin or Unpin menu actions. */
  more?: readonly MenuItem[] | undefined;
  onSelectText: (text: string) => void;
  onOpenArtifact: (name: string, version: number | undefined) => void;
  /** Any image or file attachments, shown once expanded. */
  media?: ReactNode;
}) {
  const t = useTheme();
  const now = useNow();
  const reduce = useReduceMotion();
  const { state } = useHub();
  const current = state.projects?.[chatKey];
  const bots = state.projects === undefined ? [] : Object.values(state.projects);
  const { from, to, sent } = relayEndpoints(item, current?.title ?? title);
  const lookup = (name: string) => bots.find((p) => p.title === name) ?? botNamed(name, bots);
  const fromBot = sent && current !== undefined && current.title === from ? current : lookup(from);
  const toBot = !sent && current !== undefined ? current : lookup(to);

  const [open, setOpen] = useState(() => opened.has(item.id));
  const spin = useSharedValue(open ? 180 : 0);
  useEffect(() => {
    spin.value = reduce ? (open ? 180 : 0) : withTiming(open ? 180 : 0, quick);
  }, [open, reduce, spin]);
  const chevronStyle = useAnimatedStyle(() => ({ transform: [{ rotate: `${String(spin.value)}deg` }] }));

  const toggle = () => {
    haptics.tap();
    if (open) opened.delete(item.id);
    else opened.add(item.id);
    setOpen(!open);
  };

  const preview = relayPreview(item.text);
  const time = bubbleTime(item.at, now);
  const when = fullTime(item.at, now);
  const openFill = t.dark ? "rgba(255,255,255,0.03)" : "rgba(15,23,32,0.02)";

  const menu: MenuItem[] = [
    ...(item.text.trim() === ""
      ? []
      : [
          {
            label: "Copy",
            icon: "copy" as const,
            onPress: () => {
              void Clipboard.setStringAsync(item.text);
              haptics.success();
            },
          },
          { label: "Select Text", icon: "select" as const, presents: true, onPress: () => onSelectText(item.text) },
        ]),
    ...(more ?? []),
  ];

  const header = (
    <View style={styles.head}>
      <BotRoute from={from} to={to} fromBot={fromBot} toBot={toBot} />
      <View style={styles.meta}>
        <Text style={[type.caption, styles.time, { color: t.tertiary }]} maxFontSizeMultiplier={1.4}>
          {time}
        </Text>
        <Animated.View style={chevronStyle}>
          <Icon name="chevronDown" size={12} color={t.tertiary} />
        </Animated.View>
      </View>
    </View>
  );

  const card = (
    <View
      style={[
        styles.card,
        {
          borderColor: t.separator,
          backgroundColor: open ? openFill : "transparent",
        },
      ]}
    >
      {open ? (
        <Pressable
          onPress={toggle}
          accessibilityRole="button"
          accessibilityLabel={`${from} to ${to}, ${time}`}
          accessibilityHint="Folds the message"
          accessibilityState={{ expanded: true }}
          style={({ pressed }) => [styles.top, pressed && { opacity: PRESSED_OPACITY }]}
        >
          {header}
        </Pressable>
      ) : (
        <View style={styles.top}>
          {header}
          {preview === "" ? null : (
            <Text style={[type.footnote, styles.preview, { color: t.secondary }]} numberOfLines={2}>
              {preview}
            </Text>
          )}
        </View>
      )}
      {open ? (
        <Animated.View
          entering={FadeIn.duration(reduce ? 0 : dur.quick).easing(ease.snap)}
          style={[styles.body, { borderTopColor: t.separator }]}
        >
          {item.text.trim() === "" ? null : <Markdown text={item.text} ink={t.label} ground={t.bg} />}
          <LinkedReports text={item.text} onOpen={onOpenArtifact} />
          {media}
        </Animated.View>
      ) : null}
    </View>
  );

  return (
    <View style={afterRelay ? styles.afterRelay : styles.rowGap}>
      <HoldMenu
        items={menu}
        title={when}
        radius={RELAY_RADIUS}
        color={t.bg}
        align="left"
        onPress={open ? undefined : toggle}
        accessibilityRole={open ? undefined : "button"}
        accessibilityLabel={`${from} to ${to}, ${spokenText(item.text)}, ${time}`}
        accessibilityHint={open ? undefined : "Shows the whole message"}
        accessibilityState={open ? undefined : { expanded: false }}
      >
        {card}
      </HoldMenu>
    </View>
  );
}

const styles = StyleSheet.create({
  rowGap: { marginTop: metrics.burstGap },
  afterRelay: { marginTop: space.sm },
  card: {
    borderWidth: 1,
    borderRadius: RELAY_RADIUS,
    borderCurve: "continuous",
    overflow: "hidden",
  },
  top: {
    paddingHorizontal: space.md,
    paddingVertical: 10,
    gap: 6,
  },
  head: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.sm,
  },
  route: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minWidth: 0,
  },
  end: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    flexShrink: 1,
    minWidth: 0,
  },
  name: {
    fontWeight: "500",
    flexShrink: 1,
  },
  meta: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  time: {
    fontVariant: ["tabular-nums"],
  },
  preview: {
    lineHeight: 18,
  },
  body: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: space.md,
    paddingTop: 10,
    paddingBottom: space.md,
    gap: space.sm,
  },
});
