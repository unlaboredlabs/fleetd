// A text between two bots' leads (project_message), shown the same quiet way whether sent or received: just the
// centred quiet label ("Message to [avatar] Shop" or "Message from [avatar] Shop"), clearly apart from speech bubbles
// addressed to you. Tapping expands it in place to the full formatted message in a soft quiet block; tapping again
// collapses it back to the label. Texts back to back with the same bot show as one line, "3 messages with [avatar] Shop",
// that opens to every text, each one open (chatView.ts relayRuns); tapping it again folds them back to the one line.
import * as Clipboard from "expo-clipboard";
import { useState, useSyncExternalStore, type ReactNode } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import Animated, { FadeIn } from "react-native-reanimated";
import { bubble as metrics } from "../bubble";
import { fullTime, senderOf, type RelayRun } from "../chatView";
import { botNamed, type ChatItem } from "../desktop";
import { useHubSelect } from "../hubContext";
import { shape, space, type, useTheme } from "../theme";
import { Avatar, type Pictured } from "../ui/Avatar";
import { haptics } from "../ui/haptics";
import { HoldMenu } from "../ui/HoldMenu";
import { Markdown } from "../ui/Markdown";
import type { MenuItem } from "../ui/Menu";
import { dur, ease, PRESSED_OPACITY, useReduceMotion } from "../ui/motion";
import { LinkedReports } from "./artifacts/ArtifactCard";
import { useNow } from "./time";

/** The bot avatar beside the name in the label: 16 pt, about its words' height. */
export const RELAY_AVATAR = 16;

/** The opened quiet block's corners: a block's, tighter than a speech bubble's. */
const RELAY_RADIUS = shape.block;

/** Expanded state that survives inverted-list recycling while the app runs. */
const opened = new Set<string>();

/** The list subscribes once so it can leave folded messages out of its data. */
let runsOpen = new Set<string>();
const runListeners = new Set<() => void>();
const onRuns = (l: () => void) => {
  runListeners.add(l);
  return () => void runListeners.delete(l);
};
const setRunOpen = (run: RelayRun, open: boolean) => {
  if (open === runsOpen.has(run.key)) return;
  runsOpen = new Set(runsOpen);
  if (open) {
    runsOpen.add(run.key);
    // Its texts mount open: tapped to read them, the person shouldn't tap each again.
    for (const id of run.ids) opened.add(id);
  } else runsOpen.delete(run.key);
  for (const l of runListeners) l();
};
export const useOpenRelayRuns = (): ReadonlySet<string> => useSyncExternalStore(onRuns, () => runsOpen);
export const openRelayRun = (run: RelayRun): void => setRunOpen(run, true);

/** The label's words before the bot's name; `count`, a run's: "3 messages with". */
const relayWords = (way: "from" | "to", count?: number): string =>
  count !== undefined ? `${String(count)} messages with` : way === "to" ? "Message to" : "Message from";

/** The quiet centred label: "Message to [avatar] Name" or "Message from [avatar] Name". Shared with bot mentions. */
export function BotRelayLabel({
  way,
  name,
  bot,
  count,
}: {
  way: "from" | "to";
  name: string;
  bot?: Pictured | undefined;
  /** A run of texts with the bot: "3 messages with [avatar] Name". */
  count?: number | undefined;
}) {
  const t = useTheme();
  const words = relayWords(way, count);
  return (
    <View style={styles.label}>
      <Text style={[type.caption, { color: t.quiet }]} maxFontSizeMultiplier={1.4}>
        {words}
      </Text>
      <Avatar name={name} size={RELAY_AVATAR} picture={bot} />
      <Text style={[type.caption, styles.name, { color: t.secondary }]} numberOfLines={1} maxFontSizeMultiplier={1.4}>
        {name}
      </Text>
    </View>
  );
}

interface RelayProps {
  item: ChatItem;
  /** True when the message right before this one was also a bot-to-bot relay, so consecutive labels stack cleanly. */
  afterRelay: boolean;
  /** Pin or Unpin menu actions. */
  more?: readonly MenuItem[] | undefined;
  onSelectText: (text: string) => void;
  onOpenArtifact: (name: string, version: number | undefined) => void;
  /** Any image or file attachments, shown once expanded. */
  media?: ReactNode;
}

/** A run's one line: "3 messages with [avatar] Shop", opening to every text. */
export function RelayRunLine({ run, open, afterRelay, onFold }: { run: RelayRun; open: boolean; afterRelay: boolean; onFold: (lastId: string) => void }) {
  const bot = useHubSelect((s) => {
    if (s.projects === undefined) return undefined;
    const bots = Object.values(s.projects);
    return bots.find((p) => p.title === run.bot) ?? botNamed(run.bot, bots);
  });
  const count = run.ids.length;
  return (
    <View style={[styles.unit, afterRelay ? styles.afterRelay : styles.rowGap]}>
      <Pressable
        onPress={() => {
          haptics.tap();
          setRunOpen(run, !open);
          if (open) onFold(run.ids[count - 1]!);
        }}
        hitSlop={8}
        accessibilityRole="button"
        accessibilityLabel={`${relayWords("from", count)} ${run.bot}`}
        accessibilityHint={open ? "Hides the messages" : "Shows the messages"}
        accessibilityState={{ expanded: open }}
        style={({ pressed }) => [styles.labelButton, pressed && { opacity: PRESSED_OPACITY }]}
      >
        <BotRelayLabel way="from" name={run.bot} bot={bot} count={count} />
      </Pressable>
    </View>
  );
}

export function BotRelayRow({ item, afterRelay, more, onSelectText, onOpenArtifact, media }: RelayProps) {
  const t = useTheme();
  const now = useNow();
  const reduce = useReduceMotion();
  const sender = senderOf(item) ?? { way: "from" as const, name: "another bot" };
  const bot = useHubSelect((s) => {
    if (s.projects === undefined) return undefined;
    const bots = Object.values(s.projects);
    return bots.find((p) => p.title === sender.name) ?? botNamed(sender.name, bots);
  });

  const [open, setOpen] = useState(() => opened.has(item.id));
  const toggle = () => {
    haptics.tap();
    if (open) opened.delete(item.id);
    else opened.add(item.id);
    setOpen(!open);
  };

  const when = fullTime(item.at, now);
  const heading = `${relayWords(sender.way)} ${sender.name}`;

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

  return (
    <View style={[styles.unit, afterRelay ? styles.afterRelay : styles.rowGap]}>
      {open ? (
        <>
          <Pressable
            onPress={toggle}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel={heading}
            accessibilityHint="Hides the message"
            accessibilityState={{ expanded: true }}
            style={({ pressed }) => [styles.labelButton, pressed && { opacity: PRESSED_OPACITY }]}
          >
            <BotRelayLabel way={sender.way} name={sender.name} bot={bot} />
          </Pressable>
          <View style={styles.bodyWrap}>
            <HoldMenu items={menu} title={when} radius={RELAY_RADIUS} color={t.bg} align="left">
              <Animated.View
                entering={FadeIn.duration(reduce ? 0 : dur.quick).easing(ease.snap)}
                style={[styles.body, { backgroundColor: t.fillQuiet }]}
              >
                {item.text.trim() === "" ? null : <Markdown text={item.text} ink={t.label} ground={t.bg} />}
                <LinkedReports text={item.text} onOpen={onOpenArtifact} />
                {media}
              </Animated.View>
            </HoldMenu>
          </View>
        </>
      ) : (
        <HoldMenu
          items={menu}
          title={when}
          radius={RELAY_RADIUS}
          color={t.bg}
          align="left"
          onPress={toggle}
          accessibilityRole="button"
          accessibilityLabel={heading}
          accessibilityHint="Shows the message"
          accessibilityState={{ expanded: false }}
        >
          <View style={styles.labelButton}>
            <BotRelayLabel way={sender.way} name={sender.name} bot={bot} />
          </View>
        </HoldMenu>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  rowGap: { marginTop: metrics.burstGap },
  afterRelay: { marginTop: space.xs },
  unit: {
    alignItems: "center",
    paddingHorizontal: space.sm,
  },
  labelButton: {
    minHeight: 32,
    justifyContent: "center",
    paddingVertical: 6,
    paddingHorizontal: space.md,
  },
  label: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: space.xs,
    maxWidth: "100%",
  },
  name: {
    flexShrink: 1,
  },
  bodyWrap: {
    alignSelf: "stretch",
    marginTop: 4,
  },
  body: {
    borderRadius: RELAY_RADIUS,
    borderCurve: "continuous",
    paddingHorizontal: 14,
    paddingVertical: 10,
    gap: space.sm,
  },
});
