// A chat's screens, a sheet from the live mark beside its title (ScreenCards.tsx) or its Info: the ones live now as
// pictures, a few a minute while the sheet shows (the hub's `screen_thumbs`), one asking for you first; then those
// whose task finished and that stay open a while in case it's woken again; then the ended ones. A picture or a row
// opens its live view (Screen.tsx), watching, with Take Over there, once the sheet has gone.
import type { NativeStackScreenProps } from "@react-navigation/native-stack";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AppState, Image, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { bubbleTime, listTime } from "../chatView";
import { shallowEqual, useHubSelect, useSession, type RootParams } from "../hubContext";
import { notPhone } from "../phone";
import { cardOf, cardTitle, endedSessions, finishedCards, screenCards, thumbColumns, type ScreenCard } from "../screen";
import { shape, space, type, useTheme } from "../theme";
import { haptics } from "../ui/haptics";
import { Icon } from "../ui/Icon";
import { ListRow, ListSection } from "../ui/List";
import { PRESSED_OPACITY } from "../ui/motion";
import { SHEET_GONE_MS } from "./manage/arrival";
import { sheetOptions } from "./manage/parts";
import { ICON } from "./ScreenCards";
import { recordingLine } from "./phoneView";
import { useNow } from "./time";

/** The most ended screens the sheet lists: the rest are on their agents' pages. */
const ENDED_SHOWN = 8;

export function ScreenList({ navigation, route }: NativeStackScreenProps<RootParams, "ScreenList">) {
  const t = useTheme();
  const now = useNow();
  const session = useSession();
  const key = route.params.key;
  // Narrow selector: ScreenList only re-renders when THIS chat's screens or title change, never on other bots' traffic.
  const slice = useHubSelect(
    (s) => ({
      title: s.projects?.[key]?.title,
      screens: s.screens[key],
    }),
    shallowEqual,
  );
  const who = slice?.title ?? "Its agent";
  // The phone's lends are under Phone (Phone.tsx), not here.
  const sessions = useMemo(() => notPhone(slice?.screens), [slice?.screens]);
  const live = useMemo(() => screenCards(sessions), [sessions]);
  const finished = useMemo(() => finishedCards(sessions), [sessions]);
  const ended = useMemo(() => endedSessions(sessions).slice(0, ENDED_SHOWN), [sessions]);
  const [width, setWidth] = useState(0);
  const columns = thumbColumns(width);

  useLayoutEffect(() => navigation.setOptions(sheetOptions(t, () => navigation.goBack(), undefined)), [navigation, t]);
  useEffect(() => {
    void session.readScreens(key);
  }, [session, key]);
  // The pictures come while the sheet shows and the app is in front.
  useEffect(() => {
    let release = AppState.currentState === "active" ? session.holdThumbs() : undefined;
    const sub = AppState.addEventListener("change", (s) => {
      if (s === "active") release ??= session.holdThumbs();
      else {
        release?.();
        release = undefined;
      }
    });
    return () => {
      sub.remove();
      release?.();
    };
  }, [session]);

  // The sheet goes, then the live view comes (dismissing and presenting in one step crashes UIKit).
  const opened = useRef(false);
  const open = (sessionId: string) => {
    if (opened.current) return;
    opened.current = true;
    haptics.tap();
    navigation.goBack();
    setTimeout(() => navigation.navigate("Screen", { key, sessionId }), SHEET_GONE_MS);
  };

  const gap = space.md;
  const tileWidth = columns === 0 ? 0 : (width - gap * (columns - 1)) / columns;

  return (
    <ScrollView contentInsetAdjustmentBehavior="automatic" style={{ backgroundColor: t.grouped }} contentContainerStyle={styles.list}>
      <View style={styles.grid} onLayout={(e) => setWidth(Math.floor(e.nativeEvent.layout.width))}>
        {live.length === 0 ? null : (
          <>
            <Text style={[type.footnote, styles.header, { color: t.secondary }]} accessibilityRole="header">
              Live now
            </Text>
            <View style={[styles.tiles, { gap }]}>
              {tileWidth > 0 ? live.map((c) => <Tile key={c.id} card={c} who={who} width={tileWidth} onOpen={() => open(c.id)} />) : null}
            </View>
          </>
        )}
      </View>
      {finished.length === 0 ? null : (
        <ListSection header="Task finished" footer="Their agents are done. Each stays open until the time it shows, in case its agent picks the work up again.">
          {finished.map((c) => (
            <ListRow key={c.id} icon={ICON[c.kind]} title={cardTitle(c, who)} detail={c.purpose} value={c.closesAt === undefined ? "Done" : `Until ${bubbleTime(c.closesAt, now)}`} onPress={() => open(c.id)} />
          ))}
        </ListSection>
      )}
      {ended.length === 0 ? null : (
        <ListSection header="Ended" footer="Find older screens on each agent’s page. Watch recordings in Screens on desktop or web.">
          {ended.map((s) => {
            const c = cardOf(s);
            if ((c.kind === "ios" || c.kind === "android") && c.endedAsking?.askedAgain !== false) {
              return <ListRow key={c.id} icon={ICON[c.kind]} title={c.purpose} detail={recordingLine(s)} value={listTime(s.endedAt ?? s.startedAt, now)} />;
            }
            return <ListRow key={c.id} icon={ICON[c.kind]} title={c.purpose} detail={cardTitle(c, who)} value={listTime(s.endedAt ?? s.startedAt, now)} onPress={() => open(c.id)} />;
          })}
        </ListSection>
      )}
      {live.length + finished.length + ended.length === 0 && sessions !== undefined ? <Text style={[type.subhead, styles.none, { color: t.secondary }]}>No screens yet</Text> : null}
    </ScrollView>
  );
}

/** A live screen's picture, its title and what it's for; warm while it asks for you. */
const Tile = memo(function Tile({ card, who, width, onOpen }: { card: ScreenCard; who: string; width: number; onOpen: () => void }) {
  const t = useTheme();
  const thumb = useThumb(card.id);
  const asking = card.reason !== undefined;
  const yours = card.control === "human";
  const state = asking ? "Needs you" : yours ? "Yours" : card.control === "handing_back" ? "Handed back" : "Live";
  const title = !asking && (card.kind === "ios" || card.kind === "android") && card.model ? card.model : cardTitle(card, who);
  const line = card.reason ?? card.purpose;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${title}. ${line}. ${state}`}
      accessibilityHint={asking ? "Opens the screen to take it over" : "Opens the screen to watch it"}
      onPress={onOpen}
      style={({ pressed }) => [{ width }, pressed && styles.pressed]}
    >
      <View style={[styles.picture, { height: Math.round(width * PICTURE_ASPECT), backgroundColor: t.fillQuiet, borderColor: asking ? t.warning : t.separator }, asking && styles.asking]}>
        {thumb === undefined ? (
          <Icon name={asking ? "hand" : ICON[card.kind]} size={24} color={asking ? t.warning : t.secondary} />
        ) : (
          <Image source={{ uri: `data:image/jpeg;base64,${thumb}` }} style={StyleSheet.absoluteFill} resizeMode="contain" accessibilityIgnoresInvertColors />
        )}
      </View>
      <View style={styles.tileTitle}>
        {asking ? <Icon name="hand" size={12} color={t.warning} weight="semibold" /> : <View style={[styles.dot, { backgroundColor: yours ? t.accent : t.success }]} />}
        <Text style={[type.footnote, styles.strong, { color: t.label }]} numberOfLines={1}>
          {title}
        </Text>
      </View>
      <Text style={[type.caption, { color: asking ? t.label : t.secondary }]} numberOfLines={2}>
        {line}
      </Text>
    </Pressable>
  );
});

/** A picture's box, height to width: a page's, with a phone's shown whole inside it. */
const PICTURE_ASPECT = 0.75;

/** A screen's newest picture (base64 JPEG), once the hub sent one; drawn again as each new one comes. */
function useThumb(sessionId: string): string | undefined {
  const session = useSession();
  return useSyncExternalStore(
    (change) => session.onThumbs(change),
    () => session.thumbOf(sessionId)?.jpegB64,
  );
}

const styles = StyleSheet.create({
  list: { paddingBottom: space.xl },
  grid: { marginHorizontal: space.lg, marginTop: space.lg },
  header: { paddingHorizontal: space.lg, paddingBottom: 7 },
  tiles: { flexDirection: "row", flexWrap: "wrap", rowGap: space.lg, marginBottom: space.lg },
  picture: { borderRadius: shape.mark, borderCurve: "continuous", borderWidth: StyleSheet.hairlineWidth, overflow: "hidden", alignItems: "center", justifyContent: "center" },
  asking: { borderWidth: 2 },
  tileTitle: { flexDirection: "row", alignItems: "center", gap: 6, marginTop: space.sm, marginBottom: 2 },
  dot: { width: 6, height: 6, borderRadius: 6 / 2 },
  strong: { fontWeight: "600", flexShrink: 1 },
  none: { textAlign: "center", marginTop: space.xl },
  pressed: { opacity: PRESSED_OPACITY },
});
