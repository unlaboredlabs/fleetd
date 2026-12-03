// A chat's screens on the phone. None of them stands in the thread, live or ended: an agent's screens are its work, not
// the chat's. Only one its agent asked the person to take over (a captcha, a sign-in) keeps a card there, where it
// asked, for its life: Take Over while it waits, Open while it's yours, Watch once its agent drives again, Ended after.
// While any is live, a small glass mark beside the chat's title says how many (a green dot, or a hand while one asks
// for you); a tap opens the sheet of their pictures (ScreenList.tsx), where one opens its live view (Screen.tsx),
// watching, with Take Over there. Finished ones are in the same sheet and on their agent's page.
import { useNavigation, type NavigationProp } from "@react-navigation/native";
import { memo } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { useHub, type RootParams } from "../hubContext";
import { cardOf, cardTitle, liveNow, liveOf, screenCards, type ScreenCard } from "../screen";
import type { Key } from "../store";
import { shape, space, type, useTheme } from "../theme";
import { Glass } from "../ui/Glass";
import { haptics } from "../ui/haptics";
import { Icon, type IconName } from "../ui/Icon";
import { PRESSED_OPACITY } from "../ui/motion";

export const ICON: Readonly<Record<ScreenCard["kind"], IconName>> = { browser: "browser", android: "device", ios: "device", linux_desktop: "desktop", mac: "desktop" };

/**
 * The chat's live screens in its bar, beside the title capsule: a glass mark with how many, which opens the sheet of
 * their pictures; nothing with none. It floats with the bar, taking none of the thread's height.
 */
export const ScreensLive = memo(function ScreensLive({ chatKey }: { chatKey: Key }) {
  const t = useTheme();
  const { state } = useHub();
  const who = state.projects?.[chatKey]?.title ?? "Its agent";
  const live = liveOf(screenCards(state.screens[chatKey]), who);
  const nav = useNavigation<NavigationProp<RootParams>>();
  if (live === undefined) return null;
  const open = () => {
    haptics.tap();
    nav.navigate("ScreenList", { key: chatKey });
  };
  return (
    <Glass interactive appear style={styles.live}>
      <Pressable accessibilityRole="button" accessibilityLabel={`${live.title}. ${live.line}`} accessibilityHint="Shows the live screens" hitSlop={4} onPress={open} style={styles.liveHit}>
        {live.asking ? <Icon name="hand" size={14} color={t.warning} weight="semibold" /> : <View style={[styles.liveDot, { backgroundColor: t.success }]} />}
        <Text style={[type.subhead, styles.strong, { color: t.label }]} maxFontSizeMultiplier={1.3}>
          {String(live.count)}
        </Text>
      </Pressable>
    </Glass>
  );
});

/** A screen's card where it asked for the person, in the thread; nothing for one the chat doesn't list. */
export const ScreenRow = memo(function ScreenRow({ chatKey, sessionId }: { chatKey: Key; sessionId: string }) {
  const { state } = useHub();
  const nav = useNavigation<NavigationProp<RootParams>>();
  const listed = state.screens[chatKey]?.find((s) => s.sessionId === sessionId);
  if (listed === undefined) return null;
  const who = state.projects?.[chatKey]?.title ?? "Its agent";
  const finished = listed.state === "live" && !liveNow(listed);
  return (
    <View style={styles.cards}>
      <ScreenCardView card={cardOf(listed)} who={who} finished={finished} onOpen={() => nav.navigate("Screen", { key: chatKey, sessionId })} />
    </View>
  );
});

/** What a takeover's card says and offers, as it goes: asking, yours, its agent's again, its task done, ended. */
export const cardFace = (card: ScreenCard, finished: boolean): { state: string; button: string | undefined } => {
  if (card.ended) return { state: "Ended", button: undefined };
  if (card.reason !== undefined) return { state: "Waiting for you", button: "Take Over" };
  if (card.control === "human") return { state: "You have control", button: "Open" };
  if (finished) return { state: "Task done", button: "Watch" };
  return { state: card.control === "handing_back" ? "Handed back" : "Live", button: "Watch" };
};

/** `finished`: still open, but its task is done: it says so, and is no longer live. */
export function ScreenCardView({ card, who, finished = false, onOpen }: { card: ScreenCard; who: string; finished?: boolean; onOpen: () => void }) {
  const t = useTheme();
  const asking = card.reason !== undefined && !card.ended;
  const yours = card.control === "human";
  const title = cardTitle(card, who);
  const line = card.reason ?? card.asked ?? card.purpose;
  const { state, button } = cardFace(card, finished);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${title}. ${line}. ${state}`}
      accessibilityHint={card.ended ? "Opens what is kept of it" : asking ? "Opens the screen to take it over" : "Opens the screen to watch it"}
      onPress={() => {
        haptics.tap();
        onOpen();
      }}
      style={({ pressed }) => [styles.card, { backgroundColor: asking ? t.warningSoft : t.surface }, pressed && styles.pressed]}
    >
      <View style={[styles.tile, { backgroundColor: asking ? t.warning : card.ended ? t.fillQuiet : t.accentDeep }]}>
        <Icon name={asking ? "hand" : ICON[card.kind]} size={20} color={card.ended ? t.secondary : "#FFFFFF"} weight="semibold" />
      </View>
      <View style={styles.words}>
        <View style={styles.titleRow}>
          <Text style={[type.subhead, styles.strong, { color: t.label }]} numberOfLines={1}>
            {title}
          </Text>
          {/* Asking, the card's warm ground and its hand say so: the title keeps the room. */}
          {asking ? null : (
            <>
              {card.ended ? null : <View style={[styles.dot, { backgroundColor: finished ? t.tertiary : yours ? t.accent : t.success }]} />}
              <Text style={[type.caption, styles.state, { color: t.secondary }]} numberOfLines={1}>
                {state}
              </Text>
            </>
          )}
        </View>
        <Text style={[type.footnote, { color: asking ? t.label : t.secondary }]} numberOfLines={2}>
          {line}
        </Text>
      </View>
      {button === undefined ? null : (
        <View style={[styles.button, { backgroundColor: asking ? t.accentFill : t.fillQuiet }]}>
          <Text style={[type.subhead, styles.strong, { color: asking ? t.onAccent : t.accent }]}>{button}</Text>
        </View>
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  cards: { paddingHorizontal: space.md, paddingTop: space.sm },
  card: { flexDirection: "row", alignItems: "center", gap: space.md, borderRadius: shape.card, borderCurve: "continuous", paddingVertical: space.md, paddingLeft: space.md, paddingRight: space.md },
  live: { borderRadius: 22, borderCurve: "continuous", minWidth: 44 },
  liveHit: { flex: 1, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6, paddingHorizontal: 12 },
  liveDot: { width: 8, height: 8, borderRadius: 4 },
  tile: { width: 40, height: 40, borderRadius: 12, borderCurve: "continuous", alignItems: "center", justifyContent: "center" },
  words: { flex: 1, gap: 2 },
  titleRow: { flexDirection: "row", alignItems: "center", gap: 6 },
  strong: { fontWeight: "600", flexShrink: 1 },
  dot: { width: 6, height: 6, borderRadius: 3 },
  state: { flexShrink: 0 },
  button: { minHeight: 34, borderRadius: 17, paddingHorizontal: 14, justifyContent: "center" },
  pressed: { opacity: PRESSED_OPACITY },
});
