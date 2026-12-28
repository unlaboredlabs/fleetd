// What waits for you in one bot: each question under its job's name, failures first, then the newest. A tap opens the
// question on its own page; a swipe left dismisses it, as Undo in its place says until the hub sends it. Nothing in the
// list moves while a finger is on it or just was. Once nothing waits, the chat is back.
import { useIsFocused } from "@react-navigation/native";
import type { NativeStackScreenProps } from "@react-navigation/native-stack";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import Animated, { FadeOut } from "react-native-reanimated";
import { inboxDay, inboxFailed, inboxOf, inboxRows, inboxWaits, type InboxEntry } from "../../inbox";
import { INBOX_LAST_MS, inboxHeld } from "../../desktop";
import { useHubMeta, useHubSelect, type RootParams } from "../../hubContext";
import { spokenText } from "../../spoken";
import { type, useTheme } from "../../theme";
import { haptics } from "../../ui/haptics";
import { dur, ease, PRESSED_OPACITY, rowMove, useReduceMotion } from "../../ui/motion";
import { SwipeGroup, SwipeRow, useSwipeGroup } from "../../ui/SwipeRow";
import { useNow } from "../time";
import { saidOf } from "./AskCard";
import { PageBar, usePage } from "./Page";
import { takeBack } from "./takeBack";

/** The list holds still this long after the last touch. */
const HOLDS_MS = 1_500;

export function Inbox({ navigation, route }: NativeStackScreenProps<RootParams, "Inbox">) {
  const t = useTheme();
  const reduce = useReduceMotion();
  const { session } = useHubMeta();
  const { key } = route.params;
  const page = usePage(navigation, "Inbox");
  const focused = useIsFocused();
  const swipes = useSwipeGroup();
  const on = useHubSelect((s) => s.inbox?.on === true) === true;
  const entries = useHubSelect((s) => inboxOf(s.inbox, key)) ?? NONE;
  const now = useNow();
  const today = useMemo(() => new Date(now.nowMs), [now.nowMs]);

  // Under a finger, and a moment after, every row stays where it is and says what it says now.
  const listed = useMemo(() => inboxRows(entries), [entries]);
  const [still, setStill] = useState<readonly InboxEntry[]>();
  const rows = useMemo(() => (still === undefined ? listed : inboxHeld(still, entries)), [still, listed, entries]);
  const wait = useRef<ReturnType<typeof setTimeout>>(undefined);
  const touchedAt = useRef(0);
  const hold = () => {
    clearTimeout(wait.current);
    touchedAt.current = Date.now();
    setStill((s) => s ?? listed);
  };
  const letGo = () => {
    clearTimeout(wait.current);
    touchedAt.current = Date.now();
    wait.current = setTimeout(() => setStill(undefined), HOLDS_MS);
  };
  useEffect(() => () => clearTimeout(wait.current), []);
  // Back from a question, the list is as it is now.
  useEffect(() => {
    if (!focused) setStill(undefined);
  }, [focused]);

  // The last one answered or dismissed is seen a moment, then the chat is back; switched off elsewhere, at once.
  const waits = entries.some(inboxWaits);
  useEffect(() => {
    if (!focused || (on && waits)) return;
    if (!on) return navigation.goBack();
    let timer: ReturnType<typeof setTimeout>;
    const leave = () => {
      const left = touchedAt.current + INBOX_LAST_MS - Date.now();
      if (left > 0) timer = setTimeout(leave, left);
      else navigation.goBack();
    };
    timer = setTimeout(leave, INBOX_LAST_MS);
    return () => clearTimeout(timer);
  }, [focused, on, waits, navigation]);

  const renderItem = useCallback(
    ({ item: e }: { item: InboxEntry }) => (
      <Row
        entry={e}
        day={inboxDay(e.at, today, now.locale)}
        onOpen={() => navigation.navigate("InboxQuestion", { key, id: e.id })}
        onDismiss={() => {
          haptics.success();
          session.inbox.answer(key, e.id, { dismiss: true });
        }}
        onUndo={() => takeBack(session, key, e)}
      />
    ),
    [today, now.locale, navigation, session, key],
  );
  return (
    <View style={[styles.fill, { backgroundColor: t.bg }]} onTouchStart={swipes.touched}>
      <View style={[styles.fill, { marginLeft: page.left, marginRight: page.right }]}>
        <SwipeGroup swipes={swipes}>
          <Animated.FlatList
            data={rows}
            keyExtractor={idOf}
            renderItem={renderItem}
            {...(reduce ? {} : { itemLayoutAnimation: rowMove })}
            initialNumToRender={14}
            contentInsetAdjustmentBehavior="never"
            contentContainerStyle={{ paddingTop: page.top + 12, paddingBottom: page.bottomInset + 16 }}
            scrollIndicatorInsets={{ top: page.top }}
            onTouchStart={hold}
            onTouchEnd={letGo}
            onTouchCancel={letGo}
            onScrollBeginDrag={swipes.close}
            onMomentumScrollEnd={letGo}
            ListEmptyComponent={<Text style={[type.subhead, styles.empty, { color: t.secondary }]}>Nothing is waiting</Text>}
          />
        </SwipeGroup>
        <PageBar title="Inbox" page={page} onBack={() => navigation.goBack()} />
      </View>
    </View>
  );
}

const NONE: readonly InboxEntry[] = [];
const idOf = (e: InboxEntry): string => e.id;
/** The row's words: the question, and what the bot said before it where something failed or no job's name says what it is about. */
const rowWords = (e: InboxEntry): string => {
  const { item } = e;
  const question = spokenText(item.text);
  const before = (item.job === undefined || inboxFailed(e)) && item.line !== undefined ? spokenText(item.line) : "";
  return before !== "" && before.length + question.length <= 120 ? `${before} ${question}` : question;
};
const DISMISS = [{ name: "dismiss", label: "Dismiss" }];
const UNDO = [{ name: "undo", label: "Undo" }];

const Row = memo(
  function Row({ entry: e, day, onOpen, onDismiss, onUndo }: { entry: InboxEntry; day: string | undefined; onOpen: () => void; onDismiss: () => void; onUndo: () => void }) {
    const t = useTheme();
    const waits = inboxWaits(e);
    const name = e.item.job?.title;
    const said = waits ? undefined : saidOf(e);
    const line = said?.text ?? rowWords(e);
    const failed = waits && inboxFailed(e);
    return (
      <Animated.View exiting={FadeOut.duration(dur.fast).easing(ease.snap)}>
        <SwipeRow id={e.id} leading={[]} trailing={waits ? [{ label: "Dismiss", icon: "close", color: t.accentDeep, onPress: onDismiss }] : []}>
          {(tap) => (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={[failed ? "Failed" : undefined, name, line, waits ? day : undefined].filter((w) => w !== undefined).join(", ")}
              accessibilityActions={waits ? DISMISS : e.state === "held" ? UNDO : []}
              onAccessibilityAction={() => (waits ? onDismiss() : onUndo())}
              onPress={tap(onOpen)}
              style={({ pressed }) => [styles.row, pressed && waits && { backgroundColor: t.fillQuiet }]}
            >
              <View style={styles.top}>
                {failed ? <View style={[styles.dot, { backgroundColor: t.danger }]} /> : null}
                {name === undefined ? (
                  <Text style={[type.subhead, styles.fill, { color: waits ? t.label : t.secondary }]} numberOfLines={3}>
                    {line}
                  </Text>
                ) : (
                  <Text style={[type.headline, styles.fill, waits ? { color: t.label } : [styles.done, { color: t.secondary }]]} numberOfLines={1}>
                    {name}
                  </Text>
                )}
                {waits ? (
                  day === undefined ? null : <Text style={[type.subhead, styles.day, { color: t.secondary }]}>{day}</Text>
                ) : e.state === "held" ? (
                  <Pressable accessibilityRole="button" accessibilityLabel="Undo" hitSlop={{ top: 14, bottom: 18, left: 16, right: 20 }} onPress={onUndo} style={({ pressed }) => pressed && { opacity: PRESSED_OPACITY }}>
                    <Text style={[type.subhead, styles.day, { color: t.label }]}>Undo</Text>
                  </Pressable>
                ) : null}
              </View>
              {name === undefined ? null : (
                <Text style={[type.subhead, { color: t.secondary }]} numberOfLines={3}>
                  {line}
                </Text>
              )}
            </Pressable>
          )}
        </SwipeRow>
      </Animated.View>
    );
  },
  (a, b) => a.entry === b.entry && a.day === b.day,
);

const styles = StyleSheet.create({
  fill: { flex: 1 },
  row: { gap: 1, paddingHorizontal: 20, paddingTop: 9, paddingBottom: 10 },
  top: { flexDirection: "row", alignItems: "flex-start" },
  done: { fontWeight: "500" },
  day: { lineHeight: 22, marginLeft: 12 },
  dot: { width: 9, height: 9, borderRadius: 9 / 2, marginTop: 7, marginRight: 7 },
  empty: { textAlign: "center", marginTop: 120 },
});
