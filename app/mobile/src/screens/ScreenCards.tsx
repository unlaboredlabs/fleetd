// A chat's screens on the phone. None of them stands in the thread, live or ended: an agent's screens are its work, not
// the chat's. Only one whose agent asks the person to take over now (a captcha, a sign-in) has a card there, where it
// asked, with Take Over; once taken, handed back or ended, it's gone. One that ended while it asked, before the person
// took it over, stays with Ask Again instead (no Take Over for a screen that is gone), until they ask its agent again. While any is live, a small glass mark beside the
// chat's title says how many ("4 live", and a warm dot while one asks); a tap opens the sheet of their pictures
// (ScreenList.tsx), where one opens its live view (Screen.tsx), watching, with Take Over there. Finished ones are in the
// same sheet and on their agent's page.
import { useNavigation, type NavigationProp } from "@react-navigation/native";
import { memo, useState } from "react";
import { Alert, Pressable, StyleSheet, Text, View } from "react-native";
import { useHubSelect, useSession, type RootParams } from "../hubContext";
import type { Session } from "../session";
import { notPhone } from "../phone";
import { ASKED_AGAIN, cardOf, cardTitle, ENDED_ASKING, inChat, liveOf, screenCards, type ScreenCard } from "../screen";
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
  const screens = useHubSelect((s) => s.screens[chatKey]);
  const live = liveOf(screenCards(notPhone(screens)));
  const nav = useNavigation<NavigationProp<RootParams>>();
  if (live === undefined) return null;
  const open = () => {
    haptics.tap();
    nav.navigate("ScreenList", { key: chatKey });
  };
  return (
    <Glass interactive appear style={styles.live}>
      <Pressable accessibilityRole="button" accessibilityLabel={live.label} accessibilityHint="Shows the live screens" hitSlop={4} onPress={open} style={styles.liveHit}>
        <View style={[styles.liveDot, { backgroundColor: t.success }]} />
        <Text style={[type.subhead, styles.strong, { color: t.label }]} maxFontSizeMultiplier={1.3}>
          {`${String(live.count)} live`}
        </Text>
        {live.asking === 0 ? null : <View style={[styles.liveDot, { backgroundColor: t.warning }]} />}
      </Pressable>
    </Glass>
  );
});

/** A screen's card where it asked for the person, in the thread; nothing once it no longer asks. */
export const ScreenRow = memo(function ScreenRow({ chatKey, sessionId }: { chatKey: Key; sessionId: string }) {
  const session = useSession();
  const listed = useHubSelect((s) => s.screens[chatKey]?.find((x) => x.sessionId === sessionId));
  const title = useHubSelect((s) => s.projects?.[chatKey]?.title);
  const nav = useNavigation<NavigationProp<RootParams>>();
  const askAgain = useAskAgain(session);
  if (listed === undefined || !inChat(listed)) return null;
  const who = title ?? "Its agent";
  return (
    <View style={styles.cards}>
      <ScreenCardView
        card={cardOf(listed)}
        who={who}
        onOpen={() => nav.navigate("Screen", { key: chatKey, sessionId })}
        onAskAgain={() => askAgain.run(sessionId)}
        busy={askAgain.busy}
      />
    </View>
  );
});

/** Ask Again for a screen that ended before the person took it over: its agent is told to open a new one and ask. */
export function useAskAgain(session: Session): { busy: boolean; run: (sessionId: string) => Promise<boolean> } {
  const [busy, setBusy] = useState(false);
  const run = async (sessionId: string): Promise<boolean> => {
    if (busy) return false;
    setBusy(true);
    const r = await session.askAgain(sessionId);
    setBusy(false);
    if (r.ok) {
      haptics.success();
      return true;
    }
    haptics.warning();
    Alert.alert("Couldn't Ask Again", r.error.message);
    return false;
  };
  return { busy, run };
}

/**
 * `finished`: still open, but its task is done: it says so, and is no longer live. One that ended before the person took
 * it over says so, its press `onAskAgain`.
 */
export function ScreenCardView({
  card,
  who,
  finished = false,
  onOpen,
  onAskAgain,
  busy = false,
}: {
  card: ScreenCard;
  who: string;
  finished?: boolean;
  onOpen: () => void;
  onAskAgain?: () => void;
  busy?: boolean;
}) {
  const t = useTheme();
  const asking = card.reason !== undefined && !card.ended;
  const again = card.endedAsking !== undefined && !card.endedAsking.askedAgain && onAskAgain !== undefined;
  const yours = card.control === "human";
  const title = cardTitle(card, who);
  const line = card.endedAsking === undefined ? (card.reason ?? card.purpose) : card.endedAsking.askedAgain ? ASKED_AGAIN : ENDED_ASKING;
  const button = again ? "Ask Again" : asking ? "Take Over" : yours ? "Open" : "Watch";
  const state = card.ended ? "Ended" : finished ? "Task done" : yours ? "You have control" : card.control === "handing_back" ? "Handed back" : asking ? "Waiting for you" : "Live";
  const off = (card.ended && !again) || busy;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${title}. ${line}. ${state}`}
      accessibilityHint={again ? "Asks its agent to open a new one and ask you again" : card.ended ? undefined : asking ? "Opens the screen to take it over" : "Opens the screen to watch it"}
      accessibilityState={{ disabled: off, busy }}
      disabled={off}
      onPress={() => {
        haptics.tap();
        if (again) onAskAgain();
        else onOpen();
      }}
      style={({ pressed }) => [styles.card, { backgroundColor: asking || again ? t.warningSoft : t.surface }, pressed && styles.pressed]}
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
      {card.ended && !again ? null : (
        <View style={[styles.button, { backgroundColor: asking || again ? t.accentFill : t.fillQuiet }, busy && styles.pressed]}>
          <Text style={[type.subhead, styles.strong, { color: asking || again ? t.onAccent : t.accent }]}>{button}</Text>
        </View>
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  cards: { paddingHorizontal: space.md, paddingTop: space.sm },
  card: { flexDirection: "row", alignItems: "center", gap: space.md, borderRadius: shape.card, borderCurve: "continuous", paddingVertical: space.md, paddingLeft: space.md, paddingRight: space.md },
  live: { borderRadius: 44 / 2, borderCurve: "continuous", minWidth: 44 },
  liveHit: { flex: 1, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6, paddingHorizontal: 12 },
  liveDot: { width: 8, height: 8, borderRadius: 8 / 2 },
  tile: { width: 40, height: 40, borderRadius: shape.mark, borderCurve: "continuous", alignItems: "center", justifyContent: "center" },
  words: { flex: 1, gap: 2 },
  titleRow: { flexDirection: "row", alignItems: "center", gap: 6 },
  strong: { fontWeight: "600", flexShrink: 1 },
  dot: { width: 6, height: 6, borderRadius: 6 / 2 },
  state: { flexShrink: 0 },
  button: { minHeight: 34, borderRadius: 34 / 2, paddingHorizontal: 14, justifyContent: "center" },
  pressed: { opacity: PRESSED_OPACITY },
});
