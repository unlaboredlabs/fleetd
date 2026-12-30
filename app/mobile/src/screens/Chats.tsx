// Chats, as Messages and other chat apps list them: your pinned chats as Messages' grid of large avatars over the list
// (Pinned.tsx), then whatever spoke last, each a full-bleed row with its avatar, its
// line (what waits on you, "Working…", its lead's status line, or its newest message: shared/rowLine.ts) and when,
// and a dot: orange while it needs you, else for what you haven't read (grey when muted); its bot hops while it needs you and moves while it works. Its bars are Messages' on iOS 26: a compact top
// with the person's avatar on the left, which opens Settings, and + on the
// right; at the bottom, a round button whose menu narrows the list to the unread, the chats that need you, the pinned,
// or the archived, beside the search field (ui/Toolbar.tsx). A build without that bar keeps search on top
// and the filters in the header (Android: a row of chips over the list). Swipe a row right to mark it read or unread or to pin it, left to mute
// it, as a chat swipes in Messages (ui/SwipeRow.tsx); hold it or a pinned avatar for the same in iOS's own menu
// (ui/HoldMenu.tsx). A filter or a search shows the pinned chats as rows. Pins are kept per person on the hub
// (pins.ts), and so is how far each chat was read (reads.ts); and marked unread; mute lives on this phone (prefs.ts). Search finds chats by name, messages by their words (search.ts), and what the hub finds: reports, files and older messages (Found.tsx). Pulling down reads
// the hub again. Under the pins, the chats in none of the person's sections come first, then each section under its
// quiet label (Sections.tsx), which folds it at a tap; a chat's hold menu moves it to one. A filter or a search is a
// flat list, with no labels. Beside the chat (src/split.ts), a row opens its chat in the other pane, marked while it's open.
import { useNavigation, type NavigationProp } from "@react-navigation/native";
import type { NativeStackScreenProps } from "@react-navigation/native-stack";
import { memo, useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { NativeStackHeaderItem, NativeStackHeaderItemMenu, NativeStackNavigationOptions } from "@react-navigation/native-stack";
import { ActivityIndicator, Alert, PixelRatio, Platform, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View, type ScrollEvent } from "react-native";
import Animated, { cancelAnimation, Easing, FadeIn, FadeOut, useAnimatedStyle, useSharedValue, withRepeat, withTiming } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Svg, { Circle } from "react-native-svg";
import { listSays, newBuildWords, titleFits } from "../appBuild";
import { openNewBuild, useNewBuild } from "../appBuildDevice";
import { besideBottomBar, besideTopBar, bottomPad, capsuleKey, filterChoices, filterItems, filterLabel, meAvatar, meSymbol, stripSays, type FilterChoice } from "../chatsBar";
import { listTime } from "../chatView";
import { needsComputer } from "../cloud/account";
import { firstRunShown } from "../firstRun";
import { shallowEqual, useHubMeta, useHubSelect, type ChatsParams, type RootParams } from "../hubContext";
import { chatList, chatsState, rowDot, rowLine, rowNeedsMe, sameChatRow, type ChatRow, type Filter } from "../lists";
import { pinnedSplit } from "../pinnedGrid";
import { foldedOn, MAX_PINNED, pinsOf, sectionsOf, togglePin } from "../prefs";
import { dispatchPrefs, usePrefs } from "../prefsStore";
import { allHits, exactKindsFirst, findShown, type FoundItem } from "../found";
import { matchesName, queryOf, searchMessages, type MessageHit } from "../search";
import { ownSection, sectionLines, type SectionLine } from "../sections";
import type { Strip } from "../split";
import { diskMeImage, type MeImageDrawn } from "../cacheStore";
import { lineWords, useRun, type ChatMessage } from "../desktop";
import { refOf, type Key } from "../store";
import { shape, space, type, useTheme } from "../theme";
import { searchColors } from "../ui/searchColors";
import { archiveWords, UNDO_MS } from "../archive";
import { useAnnounce } from "../ui/announce";
import { Avatar, usePicture, type Pictured } from "../ui/Avatar";
import { ME_DISC, MeImage } from "../ui/MeImage";
import { useBot } from "../ui/botState";
import { Names, useSpoken } from "../ui/Names";
import { useBeside, useBesideOpenKey, useFontScale, usePaneWidth, useStrip, type SettingsAt } from "../ui/pane";
import { useDrawerListGround } from "../ui/drawerGesture";
import { Glass, GlassGroup, liquidGlass } from "../ui/Glass";
import { haptics } from "../ui/haptics";
import { Icon, type IconName } from "../ui/Icon";
import { HoldMenu } from "../ui/HoldMenu";
import type { MenuItem } from "../ui/Menu";
import { dur, ease, rowIn, rowMove, useReduceMotion } from "../ui/motion";
import { SkeletonRow } from "../ui/Skeleton";
import { Badge, EmptyState } from "../ui/States";
import { SwipeRow, useSwipes, type SwipeAction } from "../ui/SwipeRow";
import { Toolbar, bottomBar } from "../ui/Toolbar";
import { unreachable } from "../link";
import { lazyMount } from "../ui/lazy";
import { BesideBottom, BesideTop } from "./BesideBars";
import { useFound } from "./useFound";
import { useHubWord, useLinkDown } from "./linkHeader";
import { newChatItem } from "./manage";
import { setArchived } from "./manage/api";
import { errorWords } from "./manage/parts";
import { PinnedGrid } from "./Pinned";
import { HEADER_INSET, SectionLabel, useSectionMenus } from "./Sections";
import { useRefreshing } from "./refresh";
import { useNow } from "./time";
import { DEVICE } from "../device";
import { markFirstScreenPainted } from "../firstScreen";
import { perfMark, perfOn } from "../openPerf";

const FirstRun = lazyMount(() => (require("./FirstRun") as typeof import("./FirstRun")).FirstRun);
const ConnectComputer = lazyMount(() => (require("./Cloud") as typeof import("./Cloud")).ConnectComputer);
const FoundRow = lazyMount(() => (require("./Found") as typeof import("./Found")).FoundRow);
const Marked = lazyMount(() => (require("./Found") as typeof import("./Found")).Marked);

const AVATAR = 52;
/** From this text size on (iOS's accessibility sizes) a row's time goes under its name, as List.tsx stacks a value. */
const STACKED_SCALE = 1.35;
/** How long the line that says why a change to the sections was taken back stays. */
const REFUSED_MS = 6000;
/**
 * The person's avatar in the bar: drawn at 38 pt over a 34 pt view, as iOS sizes the bar's glass circle to the view
 * (45 pt round, the same as +'s) and a wider one would stretch it into a capsule. It fills the glass, as in Messages.
 */
const ME_BOX = 34;
const ME = 38;

/**
 * The search field: in iOS 26's bottom toolbar, beside the filters (ui/Toolbar.tsx), as in Messages; without that bar,
 * under the title. It has to be in the screen's options from its first frame (App.tsx): one set later never shows.
 * Chats adds its handlers.
 */
export const searchBar = bottomBar
  ? ({ placeholder: "Search", placement: "integrated", allowToolbarIntegration: true, hideWhenScrolling: false } as const)
  : ({ placeholder: "Search", placement: "stacked", hideWhenScrolling: false } as const);

type Line =
  | { readonly t: "head"; readonly key: string; readonly title: string }
  | { readonly t: "chat"; readonly key: string; readonly row: ChatRow }
  | { readonly t: "hit"; readonly key: string; readonly hit: MessageHit }
  | { readonly t: "found"; readonly key: string; readonly item: FoundItem }
  | (Extract<SectionLine, { t: "section" }> & { readonly key: string });

/** Keys the list held when it was last drawn: one that turns up later rises in (ui/motion.ts rowIn), once. */
const useArrived = (keys: readonly string[]): ReadonlySet<string> => {
  const known = useRef<Set<string> | null>(null);
  const joined = keys.join("\n");
  return useMemo(() => {
    const now = joined === "" ? [] : joined.split("\n");
    const fresh = known.current === null ? new Set<string>() : new Set(now.filter((k) => !known.current?.has(k)));
    known.current = new Set(now);
    return fresh;
  }, [joined]);
};

export function Chats({ navigation, route }: NativeStackScreenProps<ChatsParams, "Chats">) {
  const t = useTheme();
  const reduce = useReduceMotion();
  const { session, paired } = useHubMeta();
  const prefs = usePrefs();
  const own = useNavigation<NavigationProp<RootParams>>();
  // Beside the chat, the list is a navigation tree of its own: its chats, Settings and + go to the root stack beside it.
  const beside = useBeside();
  const openKey = useBesideOpenKey();
  const root = useMemo(
    () => ({
      settings: beside?.settings ?? (() => own.navigate("Settings")),
      // One of its screens over it: the first run's Billing and Anthropic.
      settingsAt: beside?.settingsAt ?? ((screen: SettingsAt) => own.navigate("Settings", { screen, initial: screen === "ConnectModel" })),
      newChat: beside?.newChat ?? (() => own.navigate("NewProject")),
      report: beside?.report ?? ((key: Key, name: string) => own.navigate("ChatInfo", { screen: "Artifact", params: { key, name } })),
    }),
    [beside, own],
  );
  // Beside the chat (wide split or swipe-aside drawer) the list draws its own bars (BesideBars.tsx), keeping its controls
  // cleanly inside its pane on normal iPhones, folded/unfolded Duo, iPad, and Android alike.
  const ownBars = beside !== null;
  const [typed, setTyped] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const query = queryOf(typed);
  // Defer heavy message-corpus search & 60-row result list updates so typing into the native search field stays 60 fps.
  const shownQuery = useDeferredValue(query);
  // Narrow subscription: Chats ignores leadActivity, orders, screens, messagePins, turnSince, turnWorked, and chatActivity.
  const state = useHubSelect((store) => chatsState(store, query !== "" || shownQuery !== ""), shallowEqual) ?? chatsState(session.state, query !== "" || shownQuery !== "");
  const { found, asking, failed: findFailed } = useFound(session, query, findShown(state.hub));
  const noBots = state.projects !== undefined && Object.keys(state.projects).length === 0;
  // A link's filter (Open Approvals: Needs You), each time it's opened. Clear any active search query so the filter shows instead of stale results.
  const asked = beside === null ? route.params : beside.asked;
  useEffect(() => {
    if (!noBots && asked?.filter !== undefined) {
      setTyped("");
      setFilter(asked.filter);
    }
  }, [asked?.filter, asked?.at, noBots]);
  const refreshing = useRefreshing(state.projects, state.hub.phase);
  // The list's stack holds the open row (App.tsx ChatsHome), so a touch on its bars closes it too. Leaving the list
  // (Settings, a chat opened from a notification) closes it as well.
  const swiped = useSwipes();
  useEffect(() => navigation.addListener("blur", swiped.close), [navigation, swiped]);
  // No title: the bar says what the hub is doing only while there is something to say (hubWord.ts), "Connecting…" or
  // "Updating…" while the link is down, "Updated" or "Not Updated" after an update; the avatar carries no mark.
  const link = useLinkDown();
  const hubSays = useHubWord();
  // VoiceOver hears the long restart's line as it comes, as a live region says it on Android.
  useAnnounce(hubSays.line?.text);
  const word = state.hub.phase === "live" ? hubSays.word : link;
  // On the folded iPhone Duo iOS hides the list's bar while it has no title (its buttons stand in the side strip), so a
  // title would bring the bar back and push the list down by its height: there a ring round the avatar says it instead
  // (MeRing), turning while it dials, still while something stays wrong, and the words come for a moment in a capsule
  // over the list (WordCapsule), chatsBar.ts stripSays.
  // Its own bars beside the chat have room for the word, and no button of iOS's in a strip to ring.
  const sideStrip = useStrip();
  const strip = ownBars ? undefined : sideStrip;
  const titleWord = strip === undefined ? word : undefined;
  // A blip (the link down for less than its grace) keeps what the strip said, so a still ring doesn't drop out and
  // fade back, nor its capsule come again; live with nothing to say clears it.
  const kept = useRef(word);
  if (word !== undefined || state.hub.phase === "live") kept.current = word;
  const says = strip === undefined ? {} : stripSays(kept.current);
  const wordColor = kept.current?.tone === "danger" ? t.danger : t.secondary;
  // The capsule says each hub state once (chatsBar.ts capsuleKey), kept by hub on this phone: not again at each fold or
  // launch, only when a new one comes.
  const run = useRun();
  const tellKey = says.words === undefined ? undefined : capsuleKey(says.words, { update: state.hubUpdate, run, restart: state.restart });
  const [passing, setPassing] = useState<string | undefined>(undefined);
  useEffect(() => {
    if (tellKey === undefined || says.words === undefined || prefs.told[paired.hub] === tellKey) return;
    dispatchPrefs({ t: "told", hub: paired.hub, key: tellKey });
    setPassing(says.words);
  }, [tellKey, says.words, prefs.told, paired.hub]);
  useEffect(() => {
    if (passing === undefined) return;
    const gone = setTimeout(() => setPassing(undefined), CAPSULE_MS);
    return () => clearTimeout(gone);
  }, [passing]);
  const me = meAvatar(state.meName, paired.hubName, link === undefined ? "live" : state.hub.phase, link?.restart === true ? link.text : undefined);
  const mePicture = state.me === undefined ? undefined : { personId: state.me, avatar: state.meAvatar };
  // iOS's avatar button is a picture of it (ui/MeImage.tsx), drawn again when the photo, the initial or the scheme change.
  const photo = usePicture(mePicture).uri;
  const meKey = `${me.initial}|${photo ?? ""}|${String(t.dark)}`;
  // As last drawn, kept on disk: the app starts with it, and draws it only when it changes.
  const [meImage, setMeImage] = useState<MeImageDrawn | undefined>(diskMeImage.load);
  const onMeImage = useCallback(
    (uri: string) => {
      const drawn = { key: meKey, uri };
      setMeImage(drawn);
      diskMeImage.save(drawn);
    },
    [meKey],
  );
  const meIcon = meImage?.key === meKey ? meImage.uri : undefined;
  // This build takes no more updates: a newer one waits in TestFlight (appBuild.ts). The list says so where the hub's
  // word goes, while the hub has nothing to say, until it is tapped once (then Settings › App version still says it);
  // on the folded Duo, in a capsule over the list's foot, as its hub words come.
  const newBuild = useNewBuild();
  const build = listSays(newBuild.newest, prefs.newBuild) ? newBuildWords(newBuild.store) : undefined;
  const onBuild = useCallback(() => {
    haptics.select();
    if (newBuild.newest !== undefined) dispatchPrefs({ t: "newBuild", runtime: newBuild.newest });
    void openNewBuild(newBuild.store);
  }, [newBuild.newest, newBuild.store]);
  // In the title where it fits between the bar's buttons; else (the folded Duo, which has no title, the unfolded Duo's
  // narrow list pane, a small phone, a large text size) in a capsule over the list's foot.
  const listWidth = usePaneWidth();
  const winFontScale = useFontScale();
  const inTitle = strip === undefined && titleFits(listWidth, winFontScale);
  const buildTitle = inTitle && titleWord === undefined ? build : undefined;
  // The capsule stays until tapped, so the list's foot makes room for it: its height and the gaps above and
  // below it, measured, so every row scrolls clear of it. The room comes only with the capsule, and only past the last
  // row, so nothing on screen moves as it comes.
  // The room stays while a passing hub word takes the capsule's place a moment, so the list's foot doesn't jump.
  const wantsCapsule = !inTitle && build !== undefined;
  const buildCapsule = wantsCapsule && passing === undefined;
  const [capsuleHeight, setCapsuleHeight] = useState(0);
  // Over the safe area, which the list's own inset already leaves: the bar under the capsule (its own inset leaves only
  // part of it: the last row ended 2 pt into the capsule without this), the capsule and a gap under and over it.
  // Beside the chat, its own bars float over the scroll view with soft edge fades, so the list pads for them directly.
  const insets = useSafeAreaInsets();
  const insetBottom = insets.bottom;
  const ownTopPad = besideTopBar(insets.top);
  const ownBottomPad = noBots ? bottomPad(insetBottom) : besideBottomBar(insetBottom);
  const capsuleAbove = ownBars ? besideBottomBar(insetBottom) - insetBottom : strip === undefined && bottomBar ? BOTTOM_BAR : 0;
  const capsuleRoom = wantsCapsule && capsuleHeight > 0 ? (ownBars ? 0 : capsuleAbove) + capsuleHeight + 2 * space.md : 0;
  // A tap on the word opens Settings, whose Update section says what happened (UpdateFleetd.tsx), as the avatar does.
  useLayoutEffect(() => {
    if (ownBars) return;
    const text = titleWord?.text;
    // While it dials, iOS's small spinner before the words, as Mail and Messages say they're connecting.
    const busy = titleWord?.busy === true;
    const color = titleWord?.tone === "danger" ? t.danger : t.secondary;
    const openSettings = () => {
      swiped.close();
      root.settings();
    };
    navigation.setOptions({
      title: text ?? buildTitle?.title ?? "",
      headerTitle: () =>
        text === undefined ? (
          buildTitle === undefined ? null : <BuildButton words={buildTitle} onPress={onBuild} />
        ) : (
          <WordButton text={text} busy={busy} color={color} spinner={t.secondary} onPress={openSettings} />
        ),
    });
  }, [navigation, root, swiped, titleWord?.text, titleWord?.tone, titleWord?.busy, t.danger, t.secondary, buildTitle, onBuild, ownBars]);

  useLayoutEffect(() => {
    if (ownBars || noBots) return;
    navigation.setOptions({
      headerSearchBarOptions: {
        ...searchBar,
        onChangeText: (e) => setTyped(e.nativeEvent.text),
        onCancelButtonPress: () => setTyped(""),
        onFocus: () => {
          swiped.close();
          void session.readCorpus();
        },
        ...searchColors(t),
      },
    });
  }, [navigation, t, session, swiped, ownBars, noBots]);

  // This hub's pins, only of chats it has: a pin of another hub's never counts or goes up.
  const rawPins = pinsOf(prefs, paired.hub);
  const pins = useMemo(() => rawPins.filter((k) => state.projects?.[k] !== undefined), [rawPins, state.projects]);
  const all = useMemo(() => chatList(state, prefs, "all", pins), [state, prefs, pins]);
  const shown = useMemo(() => {
    if (all === undefined) return undefined;
    switch (filter) {
      case "all":
        return all;
      case "unread":
        return all.filter((r) => r.unread > 0 || r.markedUnread || rowNeedsMe(r));
      case "needsYou":
        return all.filter(rowNeedsMe);
      case "pinned":
        return all.filter((r) => r.pinned);
      case "archived":
        return chatList(state, prefs, "archived", pins);
    }
  }, [all, filter, state, prefs, pins]);
  const split = useMemo(() => pinnedSplit(shown ?? [], pins, filter, shownQuery), [shown, pins, filter, shownQuery]);
  const sections = sectionsOf(prefs, paired.hub);
  const folded = useMemo(() => foldedOn(prefs.folded, paired.hub), [prefs.folded, paired.hub]);
  // Memoized search corpus built in O(M) without O(N²) array spread copying on every keystroke.
  const searching = shownQuery !== "";
  const wantCorpus = query !== "" || searching;
  const searchSources = useMemo((): Readonly<Record<Key, readonly ChatMessage[]>> | undefined => {
    if (!wantCorpus) return undefined;
    const sources: Record<Key, ChatMessage[]> = {};
    const add = (k: Key, ms: readonly ChatMessage[] | undefined) => {
      if (ms === undefined || ms.length === 0) return;
      let list = sources[k];
      if (list === undefined) {
        list = [];
        sources[k] = list;
      }
      for (let i = 0; i < ms.length; i++) list.push(ms[i]!);
    };
    if (state.corpus !== undefined) {
      for (const k in state.corpus) add(k, state.corpus[k]);
    }
    for (const k in state.latest) add(k, state.latest[k]);
    for (const k in state.chats) add(k, state.chats[k]?.messages);
    return sources;
  }, [wantCorpus, state.corpus, state.latest, state.chats]);
  const lines = useMemo((): readonly Line[] => {
    if (shown === undefined || all === undefined) return [];
    // Sections are the whole list's: a filter's is flat. A chat keeps its key in or out of a section, so a move slides it.
    if (!searching && filter === "all") return sectionLines(split.rows, sections, folded).map((l) => (l.t === "chat" ? { t: "chat", key: l.row.key, row: l.row } : { ...l, key: `s:${l.section.id}` }));
    if (!searching) return split.rows.map((row) => ({ t: "chat", key: row.key, row }));
    const chats = all.filter((r) => matchesName(r.project.title, shownQuery));
    const held = searchSources === undefined ? [] : searchMessages(searchSources, shownQuery).filter((h) => state.projects?.[h.key] !== undefined);
    const hits = allHits(found?.messages ?? [], held, shownQuery);
    const textsOf = (item: FoundItem | undefined) => [item?.title, item?.line?.text];
    const group = (title: string, items: readonly FoundItem[]): Line[] =>
      items.length === 0
        ? []
        : [{ t: "head", key: `h:${title}`, title }, ...items.map((item): Line => ({ t: "found", key: `${item.t}:${item.key}/${item.t === "report" ? item.name : item.file.attachmentId}`, item }))];
    return [
      ...(chats.length === 0 ? [] : [{ t: "head" as const, key: "h:chats", title: "Chats" }, ...chats.map((row) => ({ t: "chat" as const, key: `c:${row.key}`, row }))]),
      ...exactKindsFirst<Line>(shownQuery, [
        { texts: textsOf(found?.reports[0]), rows: group("Reports", found?.reports ?? []) },
        { texts: textsOf(found?.files[0]), rows: group("Files", found?.files ?? []) },
        {
          texts: [hits[0]?.snippet],
          rows: hits.length === 0 ? [] : [{ t: "head", key: "h:messages", title: "Messages" }, ...hits.map((hit): Line => ({ t: "hit", key: `m:${hit.messageId}`, hit }))],
        },
      ]),
    ];
  }, [shown, all, split, searching, shownQuery, filter, sections, folded, searchSources, state.projects, found]);
  // Only animate newly-arrived rows on the normal "all" list: filter switches and search replace the whole dataset and
  // running entering/exiting/layout animations on 50+ swapped rows stalls the UI thread.
  const animateList = !reduce && !searching && filter === "all";
  const arrived = useArrived(animateList ? lines.map((l) => l.key) : EMPTY_KEYS);
  const pinArrived = useArrived(split.grid.map((r) => r.key));

  const open = (key: Key, messageId?: string) => {
    perfMark("tap", { key });
    // Navigate first so Covered marks Chats covered in the same batch as openChat's state update, avoiding a wasted
    // 30-row Chats re-render right before pushing the Chat screen.
    if (beside === null) own.navigate("Chat", messageId === undefined ? { key } : { key, messageId });
    else beside.open(key, messageId);
    if (session.openKey !== key) session.openChat(key);
  };
  const pin = (row: ChatRow) => {
    const on = !row.pinned;
    // To the hub's own pins, which the ones on show may not be yet (pins.ts).
    if (togglePin(pins, row.key, on) !== null) return void session.changePins((keys) => togglePin(keys, row.key, on) ?? keys);
    haptics.warning();
    Alert.alert(`You can pin up to ${String(MAX_PINNED)} chats`, "Unpin one to pin this one.");
  };
  const sectionMenus = useSectionMenus(session, sections, paired.hub);
  // The person's own sections on show, in order: what a label's Move Up and Move Down pass (Bots is none of them).
  const sectionsShown = lines.flatMap((l) => (l.t === "section" && ownSection(l.section) ? [l.section.id] : []));
  // Archived at once, with a quiet line over the list that takes it back.
  const [archivedLine, setArchivedLine] = useState<{ readonly row: ChatRow; readonly text: string }>();
  const archive = (row: ChatRow, undo = false) => {
    // Undo takes back the archive just made, which the row held from before it doesn't know of.
    const archivedNow = row.archived !== undo;
    const words = archiveWords(row.project.title, archivedNow);
    void setArchived(session, row.project, !archivedNow).then((r) => {
      if (!r.ok) {
        haptics.warning();
        return Alert.alert(words.failed, errorWords(r.error));
      }
      haptics.success();
      setArchivedLine(archivedNow ? undefined : { row, text: words.done });
    });
  };
  useEffect(() => {
    if (archivedLine === undefined) return;
    const gone = setTimeout(() => setArchivedLine(undefined), UNDO_MS);
    return () => clearTimeout(gone);
  }, [archivedLine]);
  useAnnounce(archivedLine?.text);
  const archiveItem = (row: ChatRow): MenuItem => ({ label: archiveWords(row.project.title, row.archived).label, icon: "archive", onPress: () => archive(row) });
  const hideItem = (row: ChatRow) => sectionMenus.hideItem(row, row.pinned ? () => pin(row) : undefined);
  // Beside Mark as Read: puts away what its lead asked, answering nothing. An approval, a sign-in or a secret stays.
  const dismissItem = (row: ChatRow): readonly MenuItem[] =>
    row.questions
      ? [
          {
            label: "Dismiss Questions",
            icon: "close",
            onPress: () =>
              void session.call("chat_ask_dismiss", { projectRef: refOf(row.key), through: row.lastSeq }).then((r) => {
                if (r.ok) return haptics.success();
                haptics.warning();
                Alert.alert("Couldn’t dismiss its questions", errorWords(r.error));
              }),
          },
        ]
      : [];
  const holdActions = (row: ChatRow): readonly MenuItem[] => {
    const [read, ...rest] = rowActions(row, pin);
    return [read, ...dismissItem(row), ...rest, sectionMenus.moveItem(row), hideItem(row), archiveItem(row)];
  };
  const { events, glideSpeed } = useMemo(trackGlide, []);
  // What a row does, as the list is now: one object for good, so a row draws again only when its own chat changed.
  const rowActs = useRef<RowActs>({ glideSpeed, open: () => undefined, pin, menu: () => [] });
  rowActs.current = { glideSpeed, open: (key, messageId) => open(key, messageId), pin, menu: holdActions };
  // A change to the sections the hub refused is taken back: a quiet line over the list says why, for a while.
  const [refused, setRefused] = useState<string>();
  useEffect(
    () =>
      session.onSectionsRefused((words) => {
        haptics.warning();
        setRefused(words);
      }),
    [session],
  );
  useEffect(() => {
    if (refused === undefined) return;
    const gone = setTimeout(() => setRefused(undefined), REFUSED_MS);
    return () => clearTimeout(gone);
  }, [refused]);
  useAnnounce(refused);
  const counts = useMemo(() => {
    let unread = 0;
    let needsYou = 0;
    if (all !== undefined) {
      for (let i = 0; i < all.length; i++) {
        const r = all[i]!;
        if ((r.unread > 0 && !r.muted) || r.markedUnread) unread++;
        if (rowNeedsMe(r)) needsYou++;
      }
    }
    return { unread, needsYou };
  }, [all]);
  const choices = useMemo(() => filterChoices(counts), [counts]);
  const pick = (f: Filter) => {
    // VoiceOver picks a filter without a touch on the list.
    swiped.close();
    if (f === filter) return;
    haptics.select();
    setFilter(f);
  };

  // The bar's sides: the avatar on the left; + on the right, and the filters' menu beside it where there's no bottom bar.
  // Where the Duo has its control strip at the side (src/split.ts sideStrip), iOS stands the bar's buttons in it, the
  // left one on top, under the status, and the list starts at the top.
  const choicesKey = JSON.stringify(choices);
  useLayoutEffect(() => {
    if (ownBars) return;
    const openSettings = () => {
      swiped.close();
      root.settings();
    };
    const avatar = <MeButton initial={me.initial} label={me.label} picture={mePicture} onPress={openSettings} />;
    const filters = filterMenu(choices, filter, pick);
    const add = newChatItem(root.newChat);
    // iOS moves only its own buttons into the strip (a view of ours stays in a row over the list), so on iOS the avatar
    // is one of its buttons, a picture of the avatar the size of + beside it (meItem), in the strip and in the bar alike.
    // The strip shows only the picture a button has as it is made: patches/react-native-screens decodes it at once.
    const left = meItem(me.initial, me.label, meIcon, openSettings);
    const options: Partial<NativeStackNavigationOptions> =
      Platform.OS === "ios"
        ? {
            unstable_headerLeftItems: () => [left],
            unstable_headerRightItems: () => (noBots ? [] : bottomBar ? [add] : [add, filters]),
          }
        : { headerLeft: () => avatar };
    navigation.setOptions(options);
    // The choices by their value, as they're made again each render; `pick` changes with the filter.
  }, [navigation, root, swiped, me.initial, me.label, state.me, state.meAvatar, meIcon, filter, choicesKey, t, ownBars, noBots]);

  // In the strip the bar has nothing left in it: iOS folds it to no height 24 pt down, yet still paints its opaque
  // background in the 10 pt over that, so the list scrolled under a hard band across its top row (F4620, measured
  // on the folded Duo's simulator: _UIBarBackground at 14 to 24 pt). A clear background there; elsewhere the bar's own.
  const inStrip = strip !== undefined;
  useLayoutEffect(() => {
    if (ownBars || Platform.OS !== "ios") return;
    navigation.setOptions({ headerStyle: inStrip ? { backgroundColor: "transparent" } : {} });
  }, [navigation, inStrip, ownBars]);

  const empty =
    // A planned restart's first seconds hold off can't-reach: the hub is back in a moment.
    shown === undefined && unreachable(state.hub) && !hubSays.hold ? (
      <EmptyState
        icon="offline"
        title={paired.cloud === true ? "Reconnecting" : "Can't Reach the Workspace"}
        body={paired.cloud === true ? `Your work carries on. If this lasts, check that this ${DEVICE} is online.` : `${paired.hubName} isn't answering. Check that this ${DEVICE} is on the workspace's network, or its VPN, and that the workspace is running.`}
        action={{
          label: "Try Again",
          onPress: () => {
            haptics.tap();
            session.wake();
          },
        }}
      />
    ) : shown === undefined ? (
      <View>
        {[0.9, 0.6, 0.8, 0.5, 0.7, 0.6].map((w, i) => (
          <SkeletonRow key={i} wide={w} />
        ))}
      </View>
    ) : query !== "" && asking ? (
      <ActivityIndicator style={styles.asking} color={t.secondary} accessibilityLabel="Searching" />
    ) : query !== "" ? (
      <EmptyState icon="search" title="No Results" body={findFailed ? "Couldn’t search older messages, reports and files. Try again in a moment." : `Nothing in your chats, reports or files says “${query}”.`} />
    ) : filter === "unread" ? (
      <EmptyState icon="doneAll" title="All Caught Up" body="Nothing you haven't read." />
    ) : filter === "needsYou" ? (
      <EmptyState icon="doneAll" title="All Caught Up" body="When a bot asks you something or needs your OK, its chat shows up here." />
    ) : filter === "pinned" ? (
      <EmptyState icon="pin" title="No Pinned Chats" body="Swipe a chat right, or hold it, and pin it to keep it on top." />
    ) : filter === "archived" ? (
      <EmptyState icon="archive" title="Nothing Archived" body="Hold a bot in Chats and pick Archive to set it aside here, with everything kept." />
    ) : firstRunShown(paired, state) ? (
      // First, before the computer's empty state: it offers the workspace's own machine right here (its join line).
      <FirstRun open={(to) => (to === "bot" ? root.newChat() : root.settingsAt(to))} />
    ) : needsComputer(paired, state) ? (
      <ConnectComputer />
    ) : (
      <EmptyState icon="bubble" title="No Chats Yet" action={{ label: "Start a bot", onPress: root.newChat }} />
    );

  const openSettings = () => {
    swiped.close();
    root.settings();
  };
  // The chats it shows are kept a screenful deep, so the one tapped opens whole from its first frame (Session.warm).
  // FlatList takes it once: the session as it is now.
  const sessionNow = useRef(session);
  sessionNow.current = session;
  const warmShown = useRef(({ viewableItems }: { viewableItems: ReadonlyArray<{ item: unknown }> }) => {
    sessionNow.current.warm(viewableItems.flatMap((v) => ((v.item as Line).t === "chat" ? [(v.item as Extract<Line, { t: "chat" }>).row.key] : [])));
  }).current;
  const sectionLabelRef = useRef((section: Extract<SectionLine, { t: "section" }>["section"]) => sectionMenus.labelItems(section, sectionsShown));
  sectionLabelRef.current = (section) => sectionMenus.labelItems(section, sectionsShown);
  const renderLine = useCallback(
    ({ item: line }: { item: Line }) => {
      const inner =
        line.t === "head" ? (
          <Text style={[type.subhead, styles.section, { color: t.secondary }]} accessibilityRole="header">
            {line.title}
          </Text>
        ) : line.t === "section" ? (
          <SectionLabel line={line} items={sectionLabelRef.current(line.section)} hub={paired.hub} />
        ) : line.t === "hit" ? (
          <HitRow hit={line.hit} picture={state.projects?.[line.hit.key]} title={state.projects?.[line.hit.key]?.title ?? ""} acts={rowActs} />
        ) : line.t === "found" ? (
          <FoundRow item={line.item} bot={state.projects?.[line.item.key]?.title ?? ""} onReport={root.report} />
        ) : (
          <SwipingChat row={line.row} open={openKey === line.row.key} acts={rowActs} />
        );
      if (!animateList || !arrived.has(line.key)) return inner;
      return <Animated.View entering={rowIn(reduce)}>{inner}</Animated.View>;
    },
    [t.secondary, paired.hub, state.projects, openKey, animateList, arrived, reduce, root],
  );
  const list = (
    <Animated.FlatList
      data={lines}
      onViewableItemsChanged={warmShown}
      keyExtractor={lineKey}
      initialNumToRender={9}
      maxToRenderPerBatch={6}
      windowSize={5}
      updateCellsBatchingPeriod={24}
      onContentSizeChange={() => {
        if (lines.length > 0) markFirstScreenPainted();
        if (perfOn) listDrawn(lines.length);
      }}
      contentInsetAdjustmentBehavior="automatic"
      // Its own bars beside the chat float over the scroll view with soft edge fades: pad the scroll content to clear them.
      {...(ownBars
        ? { contentInsetAdjustmentBehavior: "never" as const, contentContainerStyle: { paddingTop: ownTopPad, paddingBottom: ownBottomPad + capsuleRoom, flexGrow: 1 } }
        : capsuleRoom === 0
          ? {}
          : { contentContainerStyle: { paddingBottom: capsuleRoom } })}
      // No scroll bar, on any device: beside the chat (the Duo unfolded) it stood as a grey rule between the list and
      // the buttons' column.
      showsVerticalScrollIndicator={false}
      keyboardDismissMode="on-drag"
      keyboardShouldPersistTaps="handled"
      onScrollBeginDrag={swiped.close}
      {...events}
      {...(animateList ? { itemLayoutAnimation: rowMove } : {})}
      refreshControl={
        <RefreshControl
          refreshing={refreshing.on}
          onRefresh={() => {
            haptics.tap();
            refreshing.start(() => session.refresh());
          }}
          progressViewOffset={ownBars ? ownTopPad : undefined}
          tintColor={t.secondary}
        />
      }
      ListHeaderComponent={
        <>
          {hubSays.line === undefined ? null : (
            <Text style={[type.footnote, styles.slow, { color: hubSays.line.tone === "warning" ? t.warning : t.secondary }]} accessibilityLiveRegion="polite">
              {hubSays.line.text}
            </Text>
          )}
          {archivedLine === undefined ? null : (
            <View style={styles.undoLine}>
              <Text style={[type.footnote, { color: t.secondary }]} accessibilityLiveRegion="polite">
                {archivedLine.text}
              </Text>
              <Pressable accessibilityRole="button" accessibilityLabel="Undo" hitSlop={12} onPress={() => archive(archivedLine.row, true)}>
                <Text style={[type.footnote, { color: t.link }]}>Undo</Text>
              </Pressable>
            </View>
          )}
          {refused === undefined ? null : (
            <Text style={[type.footnote, styles.slow, { color: t.secondary }]} accessibilityLiveRegion="polite">
              {refused}
            </Text>
          )}
          {!ownBars && Platform.OS === "android" && query === "" && all !== undefined && all.length > 0 ? <Filters choices={choices} value={filter} onChange={pick} counts={counts} /> : null}
          {searching && lines.length > 0 && (findFailed || found?.indexing === true) ? (
            <Text style={[type.footnote, styles.slow, { color: t.secondary }]} accessibilityLiveRegion="polite">
              {findFailed ? "Couldn’t search older messages, reports and files. Try again in a moment." : "Older messages, reports and files are still being made searchable."}
            </Text>
          ) : null}
          {split.grid.length === 0 ? null : <PinnedGrid glideSpeed={glideSpeed} rows={split.grid} arrived={pinArrived} onOpen={(row) => open(row.key)} menu={holdActions} label={rowLabel} />}
        </>
      }
      // Every chat pinned: the grid is the list, with nothing under it.
      ListEmptyComponent={split.grid.length > 0 ? undefined : empty}
      renderItem={renderLine}
    />
  );
  return (
    <>
      {Platform.OS === "ios" && !ownBars && meIcon === undefined ? <MeImage initial={me.initial} photo={photo} dark={t.dark} onImage={onMeImage} /> : null}
      {ownBars ? (
        <View style={styles.fill}>
          {list}
          <BesideTop
            initial={me.initial}
            label={me.label}
            picture={mePicture}
            word={
              titleWord !== undefined ? (
                <WordButton text={titleWord.text} busy={titleWord.busy === true} color={titleWord.tone === "danger" ? t.danger : t.secondary} spinner={t.secondary} onPress={openSettings} />
              ) : buildTitle !== undefined ? (
                <BuildButton words={buildTitle} onPress={onBuild} />
              ) : null
            }
            onMe={openSettings}
            onNew={noBots ? undefined : root.newChat}
          />
          {noBots ? null : <BesideBottom
            filters={filterItems(choices, filter)}
            filtered={filter !== "all"}
            filterLabel={filterLabel(filter)}
            onPick={pick}
            search={typed}
            onSearch={setTyped}
            onFocus={() => {
              swiped.close();
              void session.readCorpus();
            }}
          />}
        </View>
      ) : (
        list
      )}
      {/* After the list: the screen's first view is the scroll view the bars follow. */}
      {strip === undefined || says.ring === undefined || kept.current === undefined ? null : (
        <MeRing key={says.ring} strip={strip} reduce={reduce} still={says.ring === "still"} color={wordColor} label={kept.current.text} />
      )}
      {strip === undefined || passing === undefined ? null : <WordCapsule words={passing} color={wordColor} strip={strip} onPress={() => root.settings()} />}
      {!buildCapsule || build === undefined ? null : <BuildCapsule words={build} left={strip?.left ?? space.lg} right={strip?.right ?? space.lg} above={capsuleAbove} onPress={onBuild} onHeight={setCapsuleHeight} />}
      {ownBars || noBots ? null : <Toolbar filters={choices} selected={filter} label={filterLabel(filter)} onSelect={pick} />}
      {sectionMenus.asking}
    </>
  );
}

/** The hub's word in the list's bar, with iOS's small spinner before it while it dials: a tap opens Settings. */
function WordButton({ text, busy, color, spinner, onPress }: { text: string; busy: boolean; color: string; spinner: string; onPress: () => void }) {
  return (
    <Pressable onPress={onPress} accessibilityRole="button" accessibilityLabel={text} accessibilityHint="Opens Settings" hitSlop={10} style={({ pressed }) => ({ opacity: pressed ? 0.5 : 1 })}>
      <View style={styles.wordRow}>
        {busy ? <ActivityIndicator size="small" color={spinner} /> : null}
        <Text style={[styles.word, { color }]} numberOfLines={1}>
          {text}
        </Text>
      </View>
    </Pressable>
  );
}

/** A newer build waiting in TestFlight, in the list's bar where the hub's word goes (appBuild.ts): a tap opens it. */
function BuildButton({ words, onPress }: { words: { readonly title: string; readonly hint: string }; onPress: () => void }) {
  const t = useTheme();
  return (
    <Pressable onPress={onPress} accessibilityRole="link" accessibilityLabel={words.title} accessibilityHint={words.hint} hitSlop={10} style={({ pressed }) => ({ opacity: pressed ? 0.5 : 1 })}>
      <Animated.View entering={FadeIn.duration(dur.base).easing(ease.snap)} style={styles.wordRow}>
        <Icon name="newBuild" size={15} color={t.link} />
        <Text style={[styles.word, { color: t.link }]} numberOfLines={1}>
          {words.title}
        </Text>
      </Animated.View>
    </Pressable>
  );
}

/** The filters as a menu in the bar, iOS's own, the one that's on ticked: where there's no bottom bar for them. */
const filterMenu = (choices: readonly FilterChoice[], filter: Filter, onPick: (f: Filter) => void): NativeStackHeaderItemMenu => ({
  type: "menu",
  label: "Filter",
  icon: { type: "sfSymbol", name: "line.3.horizontal.decrease" },
  accessibilityLabel: filterLabel(filter),
  ...(filter === "all" ? {} : { variant: "prominent" }),
  menu: {
    items: choices.map((c) => ({
      type: "action",
      label: c.title,
      ...(c.subtitle === undefined ? {} : { description: c.subtitle }),
      icon: { type: "sfSymbol", name: c.symbol },
      state: c.id === filter ? "on" : "off",
      onPress: () => onPick(c.id),
    })),
  },
});

/**
 * The avatar as one of iOS's bar buttons: its picture (`icon`, ui/MeImage.tsx), a plain solid disc inside the button's
 * glass as round + beside it; the initial on a disc of the same slate for the moment before it is drawn (chatsBar.ts
 * meSymbol). Nothing on it: the title says how the link is.
 */
const meItem = (initial: string, label: string, icon: string | undefined, onPress: () => void): NativeStackHeaderItem => ({
  type: "button",
  label: "Settings",
  icon: icon === undefined ? { type: "sfSymbol", name: meSymbol(initial) } : { type: "image", source: { uri: icon, scale: PixelRatio.get() }, tinted: false },
  tintColor: ME_DISC.light,
  accessibilityLabel: label,
  onPress,
});

/**
 * The person's avatar at the top left, as the account button of iOS 26's apps: their photo, else their initial on a
 * plain solid disc (ui/MeImage.tsx ME_DISC), in the bar's glass. It opens Settings.
 */
function MeButton({ initial, label, picture, onPress }: { initial: string; label: string; picture: Pictured | undefined; onPress: () => void }) {
  const t = useTheme();
  return (
    <Pressable onPress={onPress} accessibilityRole="button" accessibilityLabel={label} hitSlop={6} style={styles.me}>
      <View style={styles.meFace}>
        <Avatar person name={initial} size={ME} picture={picture} solid={{ fill: t.dark ? ME_DISC.dark : ME_DISC.light, ink: ME_DISC.ink }} />
      </View>
    </Pressable>
  );
}

/**
 * Where iOS stands the avatar's button in the folded Duo's strip, measured on its simulator: its centre 48 pt in from
 * the window's edge and 203 pt down, its glass 48 pt across. The ring circles it 2 pt clear of the glass.
 */
const STRIP_ME = { in: 48, down: 203 } as const;
const RING = 56;
const RING_LINE = 2;

/**
 * The hub's state round the avatar, on the folded iPhone Duo: a thin ring about its button in the side strip, as a
 * picture loading or a call ringing circles an avatar. It turns while the link is dialled; `still`, a whole ring in
 * the word's `color`, while something stays wrong, till it's put right. It is drawn on the screen's ground under iOS's
 * button and takes no room. VoiceOver reads it as its own picture, `label` (Connecting…, Not Updated, Not Connected),
 * next to the button, which opens Settings, where the rest is said; it fades in and out on the snap curve, and stands
 * still as a whole ring under Reduce Motion.
 */
function MeRing({ strip, reduce, still = false, color, label }: { strip: Strip; reduce: boolean; still?: boolean; color: string; label: string }) {
  const t = useTheme();
  const turn = useSharedValue(0);
  const whole = reduce || still;
  useEffect(() => {
    if (whole) return;
    turn.value = withRepeat(withTiming(360, { duration: 1000, easing: Easing.linear }), -1, false);
    return () => cancelAnimation(turn);
  }, [whole, turn]);
  const spin = useAnimatedStyle(() => ({ transform: [{ rotate: `${String(turn.value)}deg` }] }));
  const r = (RING - RING_LINE) / 2;
  const round = 2 * Math.PI * r;
  const side = strip.right > 0 ? { right: STRIP_ME.in - RING / 2 } : { left: STRIP_ME.in - RING / 2 };
  return (
    <Animated.View
      entering={FadeIn.duration(dur.base).easing(ease.snap)}
      exiting={FadeOut.duration(dur.fast).easing(ease.snap)}
      pointerEvents="none"
      accessible
      accessibilityRole="image"
      accessibilityLabel={label}
      style={[styles.ring, side, { top: STRIP_ME.down - RING / 2 }]}
    >
      <Animated.View style={[StyleSheet.absoluteFill, spin]}>
        <Svg width={RING} height={RING}>
          {still ? null : <Circle cx={RING / 2} cy={RING / 2} r={r} stroke={t.separator} strokeWidth={RING_LINE} fill="none" />}
          <Circle cx={RING / 2} cy={RING / 2} r={r} stroke={still ? color : t.secondary} strokeWidth={RING_LINE} fill="none" strokeLinecap="round" {...(whole ? {} : { strokeDasharray: [round * 0.28, round] })} />
        </Svg>
      </Animated.View>
    </Animated.View>
  );
}

/**
 * How far the iOS 26 bottom bar's top stands over the safe area, where it holds the filter and search (not in the
 * folded Duo's strip), measured on the unfolded iPhone Duo (iOS 27.2: its glass from 597 pt, the safe area's 34 pt
 * under a 669 pt screen).
 */
const BOTTOM_BAR = 38;

/** The capsule's words grow with the text size up to this: two lines of them stay a capsule, not a panel over the list. */
const CAPSULE_SCALE_MOST = 1.4;

/** How long the folded Duo's capsule stays: long enough to read two words, and gone before it's in the way. */
const CAPSULE_MS = 4000;

/** The capsule's mark for each word: a passing note says at a glance whether it is good news. */
const CAPSULE_ICON: Readonly<Record<string, IconName>> = { Updated: "check", "Not Updated": "error" };

/**
 * The bar's words for a moment on the folded iPhone Duo, where the list's bar has no title (chatsBar.ts stripSays): a
 * card-white capsule with a soft shadow and the word's mark that rises in at the foot of the list, over it rather than
 * pushing it, as iOS's own passing notes do ("Copied", AirPods connecting), and goes after CAPSULE_MS (Chats holds
 * it, once per hub state). A tap opens Settings, which says what happened, as the avatar does; VoiceOver hears the words.
 */
function WordCapsule({ words, color, strip, onPress }: { words: string; color: string; strip: Strip; onPress: () => void }) {
  const t = useTheme();
  const { bottom } = useSafeAreaInsets();
  useAnnounce(words);
  const icon = CAPSULE_ICON[words];
  const mark = words === "Updated" ? t.success : color;
  return (
    <Animated.View
      key={words}
      entering={FadeIn.duration(dur.base).easing(ease.snap)}
      exiting={FadeOut.duration(dur.base).easing(ease.snap)}
      pointerEvents="box-none"
      style={[styles.capsuleAt, { left: strip.left, right: strip.right, bottom: bottom + space.md }]}
    >
      <Pressable
        onPress={onPress}
        accessibilityRole="button"
        accessibilityLabel={words}
        accessibilityHint="Opens Settings"
        hitSlop={8}
        style={({ pressed }) => [styles.capsule, { backgroundColor: t.dark ? t.lifted : t.cell, opacity: pressed ? 0.7 : 1 }]}
      >
        {icon === undefined ? null : <Icon name={icon} size={17} color={mark} />}
        <Text style={[type.subhead, styles.capsuleText, { color: t.label }]}>{words}</Text>
      </Pressable>
    </Animated.View>
  );
}

/**
 * The word for a newer build waiting (appBuild.ts) where the list's title has no room for it (the folded Duo, the
 * unfolded Duo's list pane, a small phone, a large text size): the hub word's capsule, its mark and words in the
 * link's tint, there until tapped (which opens TestFlight, or the App Store) rather than passing, and out of the way of
 * a hub word's. The list makes room under its last row for it (Chats' capsuleRoom).
 */
function BuildCapsule({
  words,
  left,
  right,
  above,
  onPress,
  onHeight,
}: {
  words: { readonly title: string; readonly hint: string };
  left: number;
  right: number;
  /** What stands at the screen's foot over the safe area: the bottom bar's filter and search, or nothing. */
  above: number;
  onPress: () => void;
  onHeight: (height: number) => void;
}) {
  const t = useTheme();
  const { bottom } = useSafeAreaInsets();
  return (
    <Animated.View
      entering={FadeIn.duration(dur.base).easing(ease.snap)}
      exiting={FadeOut.duration(dur.base).easing(ease.snap)}
      pointerEvents="box-none"
      style={[styles.capsuleAt, { left, right, bottom: bottom + above + space.md }]}
    >
      <Pressable
        onPress={onPress}
        accessibilityRole="link"
        accessibilityLabel={words.title}
        accessibilityHint={words.hint}
        hitSlop={8}
        onLayout={(e) => onHeight(Math.ceil(e.nativeEvent.layout.height))}
        style={({ pressed }) => [styles.capsule, { backgroundColor: t.dark ? t.lifted : t.cell, opacity: pressed ? 0.7 : 1 }]}
      >
        <Icon name="newBuild" size={17} color={t.link} />
        <Text style={[type.subhead, styles.capsuleText, styles.buildText, { color: t.link }]} numberOfLines={2} maxFontSizeMultiplier={CAPSULE_SCALE_MOST}>
          {words.title}
        </Text>
      </Pressable>
    </Animated.View>
  );
}

/**
 * Android's filters, a row of chips over the list, as chat apps' folder tabs: the chosen one filled with the accent.
 * Unread counts its chats in the accent, Needs you the chats that wait on you in the rows' own orange.
 */
function Filters({ choices, value, onChange, counts }: { choices: readonly FilterChoice[]; value: Filter; onChange: (f: Filter) => void; counts: { readonly unread: number; readonly needsYou: number } }) {
  const t = useTheme();
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.filters} accessibilityRole="tablist">
      <GlassGroup style={styles.filterGroup} spacing={4}>
        {choices.map(({ id, title }) => ({ id, label: id === "all" ? "All" : title })).map((f) => {
          const on = f.id === value;
          const count = f.id === "unread" || f.id === "needsYou" ? counts[f.id] : 0;
          const tone = f.id === "needsYou" ? t.warning : t.accentFill;
          const face = (
            <>
              <Text style={[type.subhead, styles.filterText, { color: on ? t.onAccent : t.label }]}>{f.label}</Text>
              {count > 0 ? (
                <View style={[styles.filterCount, { backgroundColor: on ? t.onAccent : tone }]}>
                  <Text style={[type.caption2, styles.filterCountText, { color: on ? t.accentFill : f.id === "needsYou" ? "#FFFFFF" : t.onAccent }]}>{count}</Text>
                </View>
              ) : null}
            </>
          );
          return (
            <Pressable
              key={f.id}
              accessibilityRole="tab"
              accessibilityState={{ selected: on }}
              accessibilityLabel={count > 0 ? `${f.label}, ${String(count)}` : f.label}
              onPress={() => onChange(f.id)}
            >
              {liquidGlass ? (
                <Glass interactive style={styles.filter} {...(on ? { tint: t.accentFill } : {})}>
                  {face}
                </Glass>
              ) : (
                <View style={[styles.filter, { backgroundColor: on ? t.accentFill : t.fillQuiet }]}>{face}</View>
              )}
            </Pressable>
          );
        })}
      </GlassGroup>
    </ScrollView>
  );
}

/**
 * What can be done to a chat from the list: swiped, held, or with VoiceOver's actions. Read is up to the chat's newest
 * message, so what comes after counts again. `pin` pins or unpins it, and says why a pin past the most didn't take.
 */
const rowActions = (row: ChatRow, pin: (row: ChatRow) => void): readonly [MenuItem, MenuItem, MenuItem] => {
  const unread = row.unread > 0 || row.markedUnread;
  return [
    {
      label: unread ? "Mark as Read" : "Mark as Unread",
      icon: unread ? "read" : "unread",
      onPress: () => dispatchPrefs(unread ? { t: "read", key: row.key, seq: row.lastSeq } : { t: "unread", key: row.key }),
    },
    { label: row.pinned ? "Unpin" : "Pin", icon: row.pinned ? "unpin" : "pin", onPress: () => pin(row) },
    { label: row.muted ? "Unmute" : "Mute", icon: row.muted ? "unmute" : "mute", onPress: () => dispatchPrefs({ t: "mute", key: row.key, on: !row.muted }) },
  ];
};

/** The swiped row's symbols: the menu's, filled, as Messages' circles draw them. */
const FILLED: Partial<Record<IconName, IconName>> = { read: "readFill", unread: "unreadFill", pin: "pinned", unpin: "unpinFill", mute: "muteFill", unmute: "unmuteFill" };

// iOS reports velocity at release only. Measure the glide itself in points per second, without
// rendering on scroll. The last sample also covers a touch that arrives just after momentum-end
// (when bouncing, ScrollView can send those two events in reverse order).
function trackGlide() {
  let y = 0;
  let time = 0;
  let speed = 0;
  let until = 0;
  const events = Platform.OS === "ios" ? {
    scrollEventThrottle: 16,
    onScroll: (e: ScrollEvent) => {
      const next = e.nativeEvent.contentOffset.y;
      if (e.timeStamp > time && next !== y) speed = 1000 * (next - y) / (e.timeStamp - time);
      y = next;
      time = e.timeStamp;
    },
    onMomentumScrollBegin: () => { until = Infinity; },
    onMomentumScrollEnd: () => { until = performance.now() + 32; },
  } : {};
  return { events, glideSpeed: () => performance.now() < until ? speed : undefined };
}

/** What a row does: open its chat, pin it, and what its hold menu offers. */
interface RowActs {
  readonly glideSpeed: () => number | undefined;
  readonly open: (key: Key, messageId?: string) => void;
  readonly pin: (row: ChatRow) => void;
  readonly menu: (row: ChatRow) => readonly MenuItem[];
}

const sameSwipingChat = (a: { row: ChatRow; open: boolean; acts: object }, b: typeof a): boolean =>
  a.open === b.open && a.acts === b.acts && sameChatRow(a.row, b.row);

/**
 * A chat row that swipes, as in Messages: right for read (blue, a full swipe's) and pin (orange), left for mute
 * (indigo, a full swipe's too). Held, its menu offers those and the rest (Dismiss Questions, Move to Section…, Hide or Unhide, Archive).
 */
/**
 * `open`: its chat is open in the pane beside the list, which marks it as Messages on an iPad does. It draws again only
 * when its own row changed (sameChatRow): the list makes its rows anew with each change to the state.
 */
const SwipingChat = memo(function SwipingChat({ row, open, acts: latest }: { row: ChatRow; open: boolean; acts: { readonly current: RowActs } }) {
  const t = useTheme();
  const ground = useDrawerListGround() ?? t.bg;
  // Opening and pinning go through the list as it is now, which a row drawn earlier doesn't hold.
  const onPress = () => latest.current.open(row.key);
  const [read, pin, mute] = rowActions(row, (r) => latest.current.pin(r));
  // Read out with names where its preview holds fleetd's ids, as the preview shows them.
  const label = useSpoken(rowLabel(row));
  const swipe = (a: MenuItem, color: string): SwipeAction => ({ label: a.label, icon: FILLED[a.icon] ?? a.icon, color, onPress: a.onPress });
  return (
    <SwipeRow id={row.key} leading={[swipe(read, t.blue), swipe(pin, t.orange)]} trailing={[swipe(mute, t.indigo)]}>
      {(tap) => (
        <HoldMenu
          items={latest.current.menu(row)}
          radius={ROW_RADIUS}
          color={ground}
          onPress={tap(onPress)}
          glideSpeed={latest.current.glideSpeed}
          accessibilityRole="button"
          accessibilityLabel={label}
          accessibilityState={{ selected: open }}
          style={({ pressed }) => (pressed ? { backgroundColor: t.fillQuiet } : null)}
        >
          <ChatRowFace row={row} open={open} />
        </HoldMenu>
      )}
    </SwipeRow>
  );
}, sameSwipingChat);

const rowLabel = (row: ChatRow): string => {
  const said = rowLine(row);
  // Heard as waiting on you, once: a line that already says so isn't told twice.
  const words = lineWords(said);
  const line = said.tone === "want" && !words.startsWith("Waiting") ? `Waiting for you: ${words}` : words;
  const counts = [
    row.pinned ? "Pinned" : undefined,
    row.muted ? "Muted" : undefined,
    row.unread > 0 ? `${String(row.unread)} unread` : row.markedUnread ? "Unread" : undefined,
  ];
  return [row.project.title, line, ...counts].filter((s) => s !== undefined && s !== "").join(", ");
};

function ChatRowFace({ row, open = false }: { row: ChatRow; open?: boolean }) {
  const t = useTheme();
  const inDrawer = useDrawerListGround() !== undefined;
  const now = useNow();
  // What waits, "Working…", the status line, the newest message, its agents at work, else Idle (shared/rowLine.ts);
  // empty, its place held by `bottom`'s height, only until its newest messages are read.
  const said = rowLine(row);
  const text = said.text.replace(/ · /gu, ", ");
  const dot = rowDot(row);
  // A reply you haven't read: its bot is done.
  const bot = useBot(row.key, row.unread > 0 || row.markedUnread);
  const big = useFontScale() >= STACKED_SCALE;
  return (
    <View style={styles.row}>
      {/* Open beside the list: a faint rounded box inset from the edges, not a slab across the row. */}
      {open ? <View pointerEvents="none" style={[styles.open, { backgroundColor: inDrawer ? t.accentSoft : t.fillQuiet }]} /> : null}
      <Avatar name={row.project.title} size={AVATAR} picture={row.project} bot={bot} />
      <View style={styles.body}>
        <View style={[styles.top, big && styles.topStacked]}>
          <View style={[styles.name, big && styles.nameStacked]}>
            <Text style={[type.headline, styles.nameText, { color: t.label }]} numberOfLines={big ? 2 : 1}>
              {row.project.title}
            </Text>
            {row.muted ? <Icon name="mute" size={13} color={t.tertiary} /> : null}
          </View>
          <Text style={[type.footnote, { color: t.tertiary }]} numberOfLines={1}>
            {listTime(row.at, now)}
          </Text>
        </View>
        <View style={styles.bottom}>
          <Text style={[type.subhead, styles.preview, { color: t.quiet }]} numberOfLines={1}>
            {said.lead === undefined ? null : <Text style={styles.lineLead}>{said.lead} </Text>}
            <Names text={text} plain />
          </Text>
          <View style={styles.marks}>
            {dot === "needsYou" ? (
              <Badge tone="warning" />
            ) : dot !== undefined ? (
              <Badge muted={dot === "muted"} label={row.unread > 0 ? `${String(row.unread)} unread` : "Unread"} />
            ) : row.pinned ? (
              <Icon name="pinned" size={14} color={t.tertiary} />
            ) : null}
          </View>
        </View>
      </View>
    </View>
  );
}

/** A message that says what was searched for: its chat, when, and its words with the match in bold. */
const HitRow = memo(function HitRow({ hit, picture, title, acts }: { hit: MessageHit; picture: Pictured | undefined; title: string; acts: { readonly current: RowActs } }) {
  const t = useTheme();
  const now = useNow();
  const who = hit.who !== undefined ? `${hit.who}: ` : hit.author === "human" ? "You: " : "";
  const big = useFontScale() >= STACKED_SCALE;
  return (
    <Pressable onPress={() => acts.current.open(hit.key, hit.messageId)} accessibilityRole="button" accessibilityLabel={`${title}, ${who}${hit.snippet}`}>
      {({ pressed }) => (
        <View style={[styles.row, styles.hitRow, pressed && { backgroundColor: t.fillQuiet }]}>
          <Avatar name={title} size={44} picture={picture} />
          <View style={[styles.body, styles.hitBody]}>
            <View style={[styles.top, big && styles.topStacked]}>
              <Text style={[type.headline, styles.nameText, !big && styles.fill, { color: t.label }]} numberOfLines={big ? 2 : 1}>
                {title}
              </Text>
              <Text style={[type.footnote, { color: t.secondary }]}>{listTime(hit.at, now)}</Text>
            </View>
            <Text style={[type.subhead, { color: t.secondary }]} numberOfLines={2}>
              {who === "" ? null : <Text style={{ color: t.label }}>{who}</Text>}
              <Marked text={hit.snippet} marks={hit.marks} />
            </Text>
          </View>
        </View>
      )}
    </Pressable>
  );
});

const EMPTY_KEYS: readonly string[] = [];

/** A held row lifts as a card with these corners, as a chat in Messages. */
const ROW_RADIUS = shape.highlight;
const lineKey = (l: Line): string => l.key;

const styles = StyleSheet.create({
  fill: { flex: 1 },
  asking: { marginTop: 64 },
  word: { fontSize: type.subhead.fontSize, fontWeight: "600" },
  wordRow: { flexDirection: "row", alignItems: "center", gap: 6 },
  ring: { position: "absolute", width: RING, height: RING },
  capsuleAt: { position: "absolute", alignItems: "center" },
  capsule: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    borderRadius: 44 / 2,
    borderCurve: "continuous",
    paddingLeft: space.md,
    paddingRight: space.lg,
    minHeight: 44,
    shadowColor: "#000000",
    shadowOpacity: 0.12,
    shadowRadius: 16,
    shadowOffset: { width: 0, height: 4 },
  },
  capsuleText: { fontWeight: "600" },
  buildText: { flexShrink: 1, textAlign: "center" },
  undoLine: { flexDirection: "row", justifyContent: "center", gap: space.sm, paddingHorizontal: space.lg, paddingTop: space.xs, paddingBottom: space.sm },
  slow: { paddingHorizontal: space.lg, paddingTop: space.xs, paddingBottom: space.sm, textAlign: "center" },
  section: { paddingLeft: HEADER_INSET, paddingRight: space.lg, paddingTop: space.lg, paddingBottom: space.xs, fontWeight: "600" },
  filters: { paddingHorizontal: space.lg, paddingTop: space.xs, paddingBottom: space.md },
  filterGroup: { flexDirection: "row", gap: space.sm },
  filter: { flexDirection: "row", alignItems: "center", gap: 6, borderRadius: 36 / 2, borderCurve: "continuous", paddingHorizontal: 16, minHeight: 36 },
  filterText: { fontWeight: "600" },
  filterCount: { minWidth: 18, height: 18, borderRadius: 18 / 2, paddingHorizontal: 5, alignItems: "center", justifyContent: "center" },
  filterCountText: { fontWeight: "600" },
  // Air between rows instead of lines: no separators, a row a little taller than its avatar and its two lines.
  row: { flexDirection: "row", alignItems: "center", gap: space.md, paddingLeft: space.lg, minHeight: 80 },
  hitRow: { minHeight: 68 },
  body: { flex: 1, alignSelf: "stretch", justifyContent: "center", gap: 3, paddingRight: space.lg, paddingVertical: 10 },
  hitBody: { paddingVertical: 8 },
  top: { flexDirection: "row", alignItems: "baseline", gap: space.sm },
  // At the accessibility text sizes the time goes under the name, as Messages does, rather than cut it to a few letters.
  topStacked: { flexDirection: "column", alignItems: "flex-start", gap: 0 },
  name: { flex: 1, flexDirection: "row", alignItems: "center", gap: 4 },
  nameStacked: { flex: 0, alignSelf: "stretch" },
  // A medium name, a step under the headline's semibold: the list reads calm, as the desktop's sidebar does.
  nameText: { flexShrink: 1, fontWeight: "500" },
  // One line for every row, cut with an ellipsis, so rows keep one rhythm whatever their line.
  bottom: { flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 20 },
  preview: { flex: 1 },
  /** What to do, in a line that waits on you: a step stronger than the thing it names. */
  lineLead: { fontWeight: "600" },
  /** The row's one mark, centred on the preview's first line. */
  marks: { flexDirection: "row", alignItems: "center", gap: 4, height: 20 },
  open: { position: "absolute", left: space.sm, right: space.sm, top: 2, bottom: 2, borderRadius: shape.highlight, borderCurve: "continuous" },
  me: { width: ME_BOX, height: ME_BOX },
  meFace: { position: "absolute", left: (ME_BOX - ME) / 2, top: (ME_BOX - ME) / 2, width: ME, height: ME },
});

/** The chats list's first rows drawn, for a measuring build (openPerf.ts). */
let listed = false;
const listDrawn = (rows: number): void => {
  if (listed || rows === 0) return;
  listed = true;
  perfMark("list", { rows });
};
