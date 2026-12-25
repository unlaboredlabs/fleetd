// A chat's screens on the phone. None of them stands in the thread, live or ended: an agent's screens are its work, not
// the chat's. Only one whose agent asks the person to take over (a captcha, a sign-in) has a card there, where it
// asked, with Take over until they hand it back; then, or once ended, it stays quiet while the chat is open and is gone after. One
// that ended while it asked, before the person took it over, has Ask again instead (no Take over for a screen that is
// gone), until they ask its agent again. While any is live, a small glass mark beside the
// chat's title says how many ("4 live", and a warm dot while one asks); a tap opens the sheet of their pictures
// (ScreenList.tsx), where one opens its live view (Screen.tsx), watching, with Take Over there. Finished ones are in the
// same sheet and on their agent's page.
import { useNavigation, type NavigationProp } from "@react-navigation/native";
import { memo, useRef, useState } from "react";
import { Alert, Pressable, StyleSheet, Text, View } from "react-native";
import { useHubSelect, useSession, type RootParams } from "../hubContext";
import type { Session } from "../session";
import { notPhone } from "../phone";
import { ASKED_AGAIN, cardOf, KIND_WORD, liveOf, screenCards, type ScreenCard } from "../screen";
import type { Key } from "../store";
import { space, type, useTheme } from "../theme";
import { Button } from "../ui/Button";
import { Glass } from "../ui/Glass";
import { haptics } from "../ui/haptics";
import type { IconName } from "../ui/Icon";
import { Answers, AskHead, AskSheet, Said, styles as ask } from "./AskSheet";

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

/**
 * A screen's card where it asked for the person, laid out as every card that asks is (AskSheet.tsx): whose it is, why in
 * its agent's words, and Take over, which opens it with Take Over there. Once it no longer asks it stays while the chat
 * is open (Chat.tsx), how it went in its answer's place.
 */
export const ScreenRow = memo(function ScreenRow({ chatKey, sessionId }: { chatKey: Key; sessionId: string }) {
  const session = useSession();
  const listed = useHubSelect((s) => s.screens[chatKey]?.find((x) => x.sessionId === sessionId));
  const project = useHubSelect((s) => s.projects?.[chatKey]);
  const nav = useNavigation<NavigationProp<RootParams>>();
  const askAgain = useAskAgain(session);
  // Why it asked: the hub's list drops it once the person has it.
  const reason = useRef(listed?.takeoverReason ?? listed?.asked?.reason);
  if (listed === undefined) return null;
  const card = cardOf(listed);
  reason.current = listed.takeoverReason ?? reason.current;
  // Its agent waits until the person hands it back: taken over, it is still theirs to go back to.
  const asks = !card.ended && (card.reason !== undefined || card.control === "human");
  const again = card.endedAsking?.askedAgain === false;
  const kind = KIND_WORD[card.kind];
  const said = asks || again ? undefined : card.endedAsking !== undefined ? ASKED_AGAIN : card.ended ? "Ended" : "Handed back";
  const open = () => {
    haptics.tap();
    nav.navigate("Screen", { key: chatKey, sessionId });
  };
  return (
    <View style={styles.cards}>
      <View style={ask.ask}>
        <AskHead who={project?.title ?? "The bot"} picture={project}>
          {`${asks || again ? "needs" : "needed"} you in ${listed.taskId === undefined ? "its" : "an agent's"} ${kind}`}
        </AskHead>
        <AskSheet sign={card.ended ? "ended" : "turn"} icon={ICON[card.kind]} quiet={!asks && !again}>
          <Said text={reason.current ?? card.purpose} />
        </AskSheet>
        <Answers said={said}>
          {again ? (
            <Button label="Ask again" size="large" grow busy={askAgain.busy} onPress={() => void askAgain.run(sessionId)} />
          ) : (
            <Button label="Take over" size="large" grow onPress={open} />
          )}
        </Answers>
      </View>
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

const styles = StyleSheet.create({
  cards: { marginHorizontal: -2, paddingTop: space.sm },
  live: { borderRadius: 44 / 2, borderCurve: "continuous", minWidth: 44 },
  liveHit: { flex: 1, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6, paddingHorizontal: 12 },
  liveDot: { width: 8, height: 8, borderRadius: 8 / 2 },
  strong: { fontWeight: "600", flexShrink: 1 },
});
