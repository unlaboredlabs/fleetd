// One project's chat, as iOS 26's Messages draws one: the thread runs under a glass title and a
// floating glass composer, with soft edges where it meets them. Newest at the bottom, older pages as you scroll up;
// the person's bubbles on the right; the lead's, a teammate's, an agent's and a visiting bot's direct reply on the left,
// each flush at one edge under a compact header (avatar and name) where the sender changes, grouped by burst; a quiet
// centred time over a group once an hour passed; texts between two bots as their centred "Message from" line; pictures
// and files inline; the lead's text as it streams and the desktop's turn line while it works; blocks and approvals as
// cards; a skill its lead saved as one quiet line that opens it; no screen of its agents', but one asking for you now
// (a captcha, a sign-in) as one card where it asked, and a mark beside the title while any is live (ScreenCards.tsx),
// which opens a sheet of their pictures.
//
// Opening it lands on the first message you haven't read, under an "Unread Messages" bar; what you scroll past is read,
// as is everything once you're at the bottom. Scrolled up, the thread holds still while replies come, and a glass
// button takes you back down and counts what came meanwhile; the status bar's tap goes a screen older. Pressing and holding a
// bubble lifts it with iOS's own menu (ui/HoldMenu.tsx): Reply (quoted above your words), Copy, and Select Text.
// Bubbles that arrive while you look glide in with the desktop's motion (ui/motion.ts, glide.ts). Messages written offline wait
// and go when the hub is back.
//
// Smooth while a reply streams: each row draws again only when its own message changed (chatView.ts sameRow), so a
// streamed word redraws one bubble; the keyboard, the composer on it and the thread above it move together on the UI
// thread (react-native-keyboard-controller), following a finger that drags the keyboard down.
import * as Clipboard from "expo-clipboard";
import { LinearGradient } from "expo-linear-gradient";
import { useIsFocused, useNavigation, type NavigationProp } from "@react-navigation/native";
import type { NativeStackNavigationOptions, NativeStackScreenProps } from "@react-navigation/native-stack";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type ComponentRef } from "react";
import { ActionSheetIOS, ActivityIndicator, Alert, AppState, FlatList, Keyboard, Linking, Modal, PixelRatio, Platform, Pressable, StyleSheet, Text, TextInput, View, type HostInstance, type LayoutChangeEvent, type NativeScrollEvent, type NativeSyntheticEvent, type ListViewToken, type ViewStyle } from "react-native";
import { KeyboardChatScrollView, KeyboardEvents, useReanimatedKeyboardAnimation } from "react-native-keyboard-controller";
import { dockShift } from "../ui/dockShift";
import { KeyboardDock } from "../ui/KeyboardDock";
import Animated, { FadeIn, FadeOut } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { capsuleOf, findPinsShown } from "../messagePins";
import { agentName, answersOf, directReplyOf, farFailure, farOpening, farStep, foldedRunOf, isBotRelay, needsOlderToFill, relayToggleOffset, shownWindow, windowChat, aimOf, barHeld, offsetTo, AT_NEWEST, attachmentBubbles, bubbleTime, foldPictures, sentStrip, type Picture, cardOf, arrivedSince, fullTime, holdFrom, landingOf, olderOffset, outgoing, partBubbles, quoteOf, replyOf, returnOffset, sameRow, seenSeq, selectThread, sendNote, sendStays, sentSays, sendWait, streamingAt, timeLine, typedOffset, unmarked, viaNote, type Answers, type Bubble as BubbleData, type RelayRun, type ThreadRow } from "../chatView";
import { mineOf, archivedWords, arrivalsOf, deletedWords, ENTER_MS, isArchived, messagePlaceholder, chatItems, blockedStatus, holds, leadRun, onlyHello, leadStart, pickTransientStatus, replied, rowKeyOf, showBlock, stoppedOf, transientStatusExpiryMs, useOwnTurn, useWakeHold, type Arrival, type Arrivals, type AttachmentRef, type ChatMention, type ChatMentionOrigin, type TransientStatus, type Wake, type ChatMessagePin, type BotState, type ChatItem, type CommandApprovalItem, type HumanRequest, type ProjectSummary, type SecretRequestItem, proposal, connectedLine, type Proposal, QUESTIONS_DISMISS } from "../desktop";
import { shallowEqual, useHubMeta, useHubSelect, useSession, type RootParams } from "../hubContext";
import { keptRunning } from "../machines";
import { openPreview, type Stopped } from "../preview";
import { onHome, type Strip } from "../split";
import { useBeside, usePaneWidth, useStrip } from "../ui/pane";
import { SheetRoom } from "../ui/StripRoom";
import { linkStatus } from "../link";
import { chatStatus } from "../chatStatus";
import { chatStarters, isPutAway } from "../chatView";
import { useHubWord } from "./linkHeader";
import { useCanStop } from "../stopProbe";
import { dispatchPrefs, getPrefs, usePrefs } from "../prefsStore";
import { initialComposerHeight, listButtonLabel, otherBotDot, shouldGlideRows, type OtherBotDot } from "../drawer";
import { useDrawerActions, useDrawerActive } from "../ui/drawerGesture";
import { ListBarImage, ListMenuIcon } from "../ui/ListBarImage";
import type { DraftReply } from "../drafts";
import { changeDraft } from "../draftsStore";
import { askOf, chatScreens, inChat } from "../screen";
import { openingChat, keyOf, refOf, type Key } from "../store";
import { bubbleMentionsOf, mentionedBotsOf, mentionOptionsOf, mentionsMe, mentionsSupported, toMentionInputs, toOptimisticMentions, type BubbleMention, type DraftMention, type MentionOption } from "../mentions";
import { chipRanges, shiftSpans, type DraftChip } from "../modelChips";
import { answerProblem, approvalOutcome, botCard, botItemNow, needsMe, waitsOnOther } from "../lists";
import { parseInline } from "../markdown";
import { type Palette, shape, space, type, useTheme } from "../theme";
import { upload } from "../upload";
import { Avatar, type Pictured } from "../ui/Avatar";
import { useBot, useJustDone } from "../ui/botState";
import { bubble as metrics, jumbo, threadLeast } from "../bubble";
import { Bubble, Jumbo } from "../ui/Bubble";
import { Button } from "../ui/Button";
import { ConnectButton } from "../ui/ConnectButton";
import { OpenModels, useEndsStop } from "../ui/OpenModels";
import { DismissAsk } from "../ui/DismissAsk";
import { Card } from "../ui/Card";
import { Composer, type PendingFiles } from "../ui/Composer";
import { announce } from "../ui/announce";
import { EdgeEffect } from "../ui/EdgeEffect";
import { BOTTOM_EDGE_TAIL, bottomEdgeFade, EDGE_TAIL, topEdgeFade } from "../ui/edgeFade";
import { Glass } from "../ui/Glass";
import { haptics } from "../ui/haptics";
import { Icon } from "../ui/Icon";
import { HoldMenu } from "../ui/HoldMenu";
import { ArtifactLinks, Grid, Markdown } from "../ui/Markdown";
import { FileBubble, ImageBubble, ImageStrip, ImageViewer, type OpenedImage } from "../ui/Media";
import { shareFile } from "../shareFile";
import { setArchived } from "./manage/api";
import { errorWords } from "./manage/parts";
import { RevealArea, Revealed } from "../ui/Reveal";
import type { MenuItem } from "../ui/Menu";
import { bubbleIn, dur, ease, glide, PRESSED_OPACITY, useReduceMotion } from "../ui/motion";
import { glideOf } from "../glide";
import { SkeletonThread } from "../ui/Skeleton";
import { StateGlyph } from "../ui/StateGlyph";
import { StatusBarTap } from "../ui/StatusBarTap";
import { arrivedReplies, bubbleActions, bubbleLabel, spokenText } from "../spoken";
import { BotCard } from "./BotCard";
import { ApprovalCard, ApprovalOutcomeLine } from "./ApprovalCard";
import { BotRelayRow, openRelayRun, RelayRunLine, setRelayRunOpen, useOpenRelayRuns } from "./BotRelay";
import { ArtifactCard, LinkedReports, ReportsList } from "./artifacts/ArtifactCard";
import { listArtifacts, touchesArtifacts } from "./artifacts/api";
import { oneWait, Typing, type TypedCard } from "../ui/typing";
import { SecretCard, SignInCard } from "./SignIn";
import { ImportCard, ImportOutcomeLine } from "./vault/ImportCard";
import type { VaultImportCard } from "./vault/types";
import { artifactsShown, linkTarget, type ReportsState } from "./artifacts/model";
import { ScreenRow, ScreensLive } from "./ScreenCards";
import { PIN_ROOM, PinCapsuleView, PinnedSheet } from "./PinnedMessages";
import { Symbol, useRead } from "./manage/parts";
import type { SkillSaved } from "./manage/skillsModel";
import { setupLine } from "./setupChanged";
import { SetupChangedLine } from "./SetupChangedLine";
import { heldLine } from "../botMemory";
import { TURN_LINE_HEIGHT, TurnLine } from "./TurnLine";
import { WakeRow, WakeSlot } from "./WakeRow";
import { oursOnly } from "../machines";
import { chatWakeIn, machineOfflineFor, staleAt, transientStatusIn } from "../wake";
import { useNow } from "./time";
import { leadActivityOf, leadActivitySinceOf } from "../turn";
import { markFirstScreenPainted } from "../firstScreen";
import { perfMark, perfOn } from "../openPerf";
import { PrCard } from "./pr/PrCard";
import { ReportBlock } from "../ui/report/ReportBlock";

/** The bar's height under the status bar, and its glass buttons', as iOS 26's own (Messages' are 44). */
const BAR = 54;
const BAR_BUTTON = 44;
/**
 * Where the bar stands on a window with no top inset (the iPhone Duo unfolded): its buttons' middle 48 pt down, as the
 * native bars' there (measured).
 */
const BAR_TOP_BARE = 26;
/** How long the keyboard takes up, for a field tapped with it up already or coming. */
const TYPED_MS = 400;
/**
 * How far toward the iPhone Duo's side strip iOS's bar centres its title from the middle of the thread beside the
 * strip, in every strip pose (measured: 10.1 pt closed, 9.7 open beside the list).
 */
const STRIP_TITLE_DRIFT = 10;

/** Scrolled up further than this from the newest, the button down shows. */
const AWAY = 280;
/** How many rows a thread draws first: one viewport of bubbles so opening a chat avoids offscreen initial mounts. */
const INITIAL_ROWS = 8;

/**
 * What a chat's thread does that its rows need: replies, the image viewer, jumping to a message, who wrote one. The
 * same object for as long as the chat is open, so rows that didn't change don't draw again.
 */
interface ThreadActions {
  /** Nobody can write to it (archived or deleted): its questions take no answer. */
  readonly closed: boolean;
  readonly reply: (target: { readonly id: string; readonly part: number; readonly who: string; readonly quote: string }) => void;
  readonly selectText: (text: string) => void;
  readonly openImage: (image: OpenedImage) => void;
  readonly jumpTo: (messageId: string) => void;
  /** Whose the message is, as a reply's quote names them: "You", or the chat's lead. */
  readonly whoWrote: (messageId: string) => string;
  readonly answer: (text: string, target: Omit<DraftReply, "quote">) => void;
  /** A skill its lead saved, opened over its Info screen. */
  readonly openSkill: (name: string) => void;
  /** An artifact a card or link names, opened over its Info screen: its newest version, or `version`; another bot's over that bot's. */
  readonly openArtifact: (name: string, version: number | undefined, key?: string) => void;
  /** A PR its card names, over its Info screen: its review as one verdict. */
  readonly openPr: (repo: string, number: number, title: string | undefined) => void;
  /** The project's Info screen, where a setup change its lead made shows. */
  readonly openInfo: () => void;
  /** Its Memory over its Info screen, where an admin keeps a held memory line or not. */
  readonly openMemory: () => void;
  /** Pin or Unpin on a bubble, for everyone in the chat; undefined on a hub that doesn't keep pins. */
  readonly pin: ((messageId: string, on: boolean) => void) | undefined;
  /** Puts away what the lead asked in its own words, answering nothing; undefined where nothing can: a hub from before it could, or a chat nobody can write to. */
  readonly dismiss: ((messageId: string, part: number) => void) | undefined;
  /** Opens another bot's chat (optionally at a specific message), e.g. from a `@bot` chip or cross-bot link. */
  readonly openBot: (key: Key, messageId?: string) => void;
  /** Stable mention tap handler passed into React.memo(Markdown) so bubbles never lose memoization. */
  readonly openMention: (mention: BubbleMention) => void;
  /** Opens or closes a folded bot-to-bot run while keeping the tapped line anchored in view. */
  readonly toggleRelayRun: (run: RelayRun, open: boolean) => void;
  readonly markRelayRun: (key: string, node: HostInstance | null) => void;
}

export function Chat({ navigation, route }: NativeStackScreenProps<RootParams, "Chat">) {
  const t = useTheme();
  const reduce = useReduceMotion();
  const { session } = useHubMeta();
  const chatKey = route.params.key;
  // Opened again after the app was closed: drawn where it was scrolled to from its first frame (cache.ts OpenChat).
  const [reopened] = useState(route.params.at);
  const insets = useSafeAreaInsets();
  // Beside the list (side-by-side on wide windows, or swipe-aside drawer on narrow phones), a chat straight on Home has
  // nothing to go back to: in wide mode the list stays visible; in narrow drawer mode a button opens the list.
  const beside = useBeside();
  const wide = beside?.wide === true;
  const besideList = beside !== null && onHome(navigation.getState().routes, navigation.getState().routes.findIndex((r) => r.key === route.key));
  const drawer = useDrawerActions();
  const showListButton = besideList && !wide && drawer !== null;

  // Narrow selector: Chat ONLY re-renders when THIS chat's own data or hub connection changes, never on other bots/orders/requests.
  // Returns ONLY primitives or stable store references (never freshly allocated objects) so useSyncExternalStore snapshots are idempotent.
  const slice = useHubSelect(
    (state) => {
      const proj = state.projects?.[chatKey];
      const chatRaw = state.chats[chatKey];
      return {
        hub: state.hub,
        me: state.me,
        projectsLoaded: state.projects !== undefined,
        project: proj,
        deletedBy: proj === undefined ? state.deletedBy?.[chatKey] : undefined,
        chatState: state.chatStates[chatKey],
        chatRaw,
        latest: chatRaw === undefined ? state.latest[chatKey] : undefined,
        olderError: state.olderErrors[chatKey],
        sends: mineOf(state.sends[chatKey], state.me),
        opening: state.windows[chatKey],
        pins: state.messagePins[chatKey],
        worked: state.turnWorked[chatKey],
        screens: state.screens[chatKey],
        chatActivity: state.chatActivity?.[chatKey],
        leadActivity: leadActivityOf(state, chatKey),
        leadActivitySince: leadActivitySinceOf(state, chatKey),
        skewMs: state.skewMs,
        machineOffline: proj !== undefined && machineOfflineFor(state, chatKey),
        ours: oursOnly(state.machines),
        blocked: state.blocked?.[chatKey],
        moved: state.moved?.[chatKey],
        turnEnded: state.turnEnded?.[chatKey],
        waitEnded: state.waitEnded?.[chatKey],
      };
    },
    shallowEqual,
  );
  const hub = slice?.hub ?? session.state.hub;
  const me = slice?.me;
  const project = slice?.project;
  const chatState = slice?.chatState;
  const chatRaw = slice?.chatRaw;
  const latest = slice?.latest;
  const chat = useMemo(() => chatRaw ?? openingChat(latest), [chatRaw, latest]);
  const olderError = slice?.olderError;
  const sends = slice?.sends;
  // Opened at a message far back (a search hit, a pin): the page around it, until it joins the chat (chatView.ts FarWindow). Your
  // sends on their way are at the newest end, which it isn't.
  // A window still reading the page around its message isn't drawn: the chat stays as it was until the page comes.
  const opening = slice?.opening;
  const win = shownWindow(opening);
  const items = useMemo(() => (win === undefined ? chatItems(chat, sends ?? []) : chatItems(windowChat(win), [])), [chat, sends, win]);
  // A window closed from here (back to the newest, a send, a jump), as against one that joined the chat as it was read on.
  const closing = useRef(false);
  const closeWindow = useCallback(() => {
    closing.current = true;
    session.closeWindow(chatKey);
  }, [session, chatKey]);
  const pins = slice?.pins;
  const capsule = useMemo(() => capsuleOf(pins), [pins]);
  const pinned = useMemo(() => new Set((pins ?? []).map((p) => p.messageId)), [pins]);
  const canPin = findPinsShown(hub);
  const canDismiss = hub.phase === "live" && hub.features?.includes(QUESTIONS_DISMISS) === true;
  const [pinsOpen, setPinsOpen] = useState(false);
  const run = leadRun(chatState?.leadWorking === true, slice?.leadActivity);
  const working = run === "working";
  // Your message waiting on a reply, its lead's reply streaming or not.
  const newest = items.at(-1);
  const writing = newest?.state === "streaming";
  // A wait for the lead's start turns stale on the clock, with nothing else changing: drawn again then (wake.ts staleAt).
  const liveState = session.state;
  const staleBy = staleAt(liveState, chatKey);
  const [, setStaleTick] = useState(0);
  useEffect(() => {
    if (staleBy === undefined) return;
    const timer = setTimeout(() => setStaleTick((n) => n + 1), Math.max(0, staleBy - Date.now()) + 50);
    return () => clearTimeout(timer);
  }, [staleBy]);
  // While your message waits on a reply, the bot in the reply's place (shared/wakeHold.ts): its slot comes with your
  // message, the bot in it a moment on, and the reply takes its place, its first streamed words included. The lead's own
  // turns show nothing here (chatWakeIn).
  const waking = chatWakeIn(liveState, chatKey, writing);
  const streamed = writing && newest !== undefined && partBubbles(newest).length > 0;
  const slot = useWakeHold(win === undefined && waking !== undefined && !streamed, streamed || replied(chatRaw?.messages));
  // Held on past the wait's end (MIN_SHOWN_MS), the bot is drawn as it last was.
  const lastWake = useRef<Wake | undefined>(undefined);
  if (waking !== undefined) lastWake.current = waking;
  const wake = slot.shown ? (waking ?? lastWake.current) : undefined;
  // Live transient `chat.activity` status (or persisted wait-ending failure notice) shown under the lead's bubble until done.
  const rawStatus = useMemo(
    () => pickTransientStatus(slice?.chatActivity, chatState?.waitEndedNotice),
    [slice?.chatActivity, chatState?.waitEndedNotice],
  );
  const [expiredStatusSeq, setExpiredStatusSeq] = useState<number>();
  const statusExpiry = transientStatusExpiryMs(rawStatus);
  useEffect(() => {
    if (rawStatus === undefined || statusExpiry === undefined) return;
    const timer = setTimeout(() => setExpiredStatusSeq(rawStatus.seq), Math.max(0, statusExpiry - Date.now()));
    return () => clearTimeout(timer);
  }, [rawStatus, statusExpiry]);
  const activityStatus =
    win !== undefined || rawStatus === undefined || (statusExpiry !== undefined && expiredStatusSeq === rawStatus.seq)
      ? undefined
      : transientStatusIn(session.getState(), chatKey, rawStatus.receivedAtMs);
  const live = hub.phase === "live";
  // Stop while the lead works, as the desktop's: chat_stop stops its running step and the project's agents, and its
  // line in the chat says what stopped. One press at a time, each its own request: the hub answers a request sent
  // again (the link dropped) with the line it already wrote, stopping nothing twice. The composer has it only on your
  // turn (one your message waited on, until it ends); the lead's own turns (an agent's news, an automation) change
  // nothing over the composer (D855), and any turn stops from the title's hold menu.
  const canStop = useCanStop(session, working);
  const own = useOwnTurn(waking !== undefined, working);
  const stopping = useRef(false);
  const stop = useCallback(() => {
    if (stopping.current) return;
    stopping.current = true;
    haptics.tap();
    void session.call("chat_stop", { projectRef: refOf(chatKey), clientRequestId: stopId() }).then((r) => {
      stopping.current = false;
      if (r.ok) return;
      haptics.warning();
      Alert.alert(`${project?.title || "The bot"} wasn't stopped`, r.error.message);
    });
  }, [session, chatKey, project?.title]);
  const stoppable = working && live && canStop;
  const titleStop = stoppable ? stop : undefined;
  // What was read when the chat opened: the unread bar stays there while it's open, as chat apps' does.
  // What was unread is what had come by then: a reply that comes while you look isn't.
  const [readAtOpen] = useState(() => getPrefs().read[chatKey]);
  const lastAtOpen = useRef<number | undefined>(undefined);
  if (lastAtOpen.current === undefined && chatState !== undefined) lastAtOpen.current = chatState.lastSeq;
  const unreadFrom = readAtOpen !== undefined && (lastAtOpen.current ?? 0) > readAtOpen ? readAtOpen : undefined;
  const worked = slice?.worked;
  // A screen has a card while it asks for you, where it asked (screen.ts inChat), and once it did while this chat is open; not in a window far back, which doesn't reach the newest.
  const screens = slice?.screens;
  const [asked, setAsked] = useState<ReadonlySet<string>>(new Set());
  const asking = screens?.filter((s) => inChat(s) && !asked.has(askOf(s))) ?? [];
  if (asking.length > 0) setAsked(new Set([...asked, ...asking.map(askOf)]));
  const screenTimes = useMemo(() => (win !== undefined ? [] : chatScreens(screens, asked)), [screens, asked, win]);
  const openRuns = useOpenRelayRuns();
  const thread = useMemo(() => selectThread(worked, unreadFrom, me, screenTimes, chat.hasOlder, openRuns), [worked, unreadFrom, me, screenTimes, chat.hasOlder, openRuns]);
  const { newestFirst, openAsks, openWords, arrivalItems, linksReports } = useMemo(() => thread(items), [items, thread]);
  // A bot someone else deleted keeps its chat open, under its name, until you go back: the composer's place says who.
  const deletedBy = slice?.deletedBy;
  const lastTitle = useRef("Chat");
  useEffect(() => {
    if (project !== undefined) lastTitle.current = project.title;
  }, [project]);
  const title = project?.title ?? lastTitle.current;
  // The iPhone Duo unfolded has no top inset (its status is a column at the right, `insets.right`), yet iOS lays its
  // own bars, the list's beside the chat among them, a status bar's height down: the chat's bar lines up with them.
  const barTop = insets.top > 0 ? insets.top : BAR_TOP_BARE;
  // Where the Duo has its control strip at the side (src/split.ts, ui/pane.ts useStrip), the thread and composer stay
  // out of it, and Back and Info go to iOS's own bar, which puts them in the strip under the status, where it puts every
  // bar's buttons in that pose: how far down the status reaches differs between poses, and only iOS knows it. Beside
  // the list, the chat touches only the right edge.
  const strip = useStrip();
  const paneWidth = usePaneWidth();
  const stripLeft = strip?.left ?? 0;
  const stripRight = strip?.right ?? 0;
  const inStrip = strip !== undefined;
  const goBack = besideList ? undefined : () => navigation.goBack();
  // Where the thread starts under the bar (iOS draws it over the thread; Android's stack draws it above), and the pins'
  // capsule under it.
  const barEnd = Platform.OS === "ios" ? barTop + BAR : 0;
  const pinRoom = capsule === undefined ? 0 : PIN_ROOM;
  const top = barEnd + pinRoom;

  // Which bubbles enter with motion: what arrives while the chat is open and live (arrivalsOf).
  const arrivals = useRef<Arrivals | undefined>(undefined);
  const entering = useMemo(() => {
    // Not until its first page is in: what the chat opens with shows still.
    if (!chat.loaded) return new Map<string, { at: number; step: number }>();
    arrivals.current = arrivalsOf(arrivals.current, arrivalItems, live, Date.now());
    return arrivals.current.entering;
  }, [arrivalItems, live, chat.loaded]);
  // VoiceOver says each reply that comes in while you look, as Messages does.
  const heard = useRef(new Set<Arrival>());
  useEffect(() => {
    for (const said of arrivedReplies(heard.current, entering, arrivalItems, title)) announce(said);
  }, [entering, arrivalItems, title]);

  // The session follows one chat, the one on top: back to this one from a chat opened over it, it's followed again
  // (its newest page read, as the session holds only the chats opened last).
  const onTop = useIsFocused();
  useEffect(() => {
    if (onTop && session.openKey !== chatKey) session.openChat(chatKey);
  }, [session, chatKey, onTop]);
  useEffect(
    () => () => {
      session.leaveChat(chatKey);
      // Opened again, it lands on the first unread or the newest, as ever.
      session.closeWindow(chatKey);
    },
    [session, chatKey],
  );

  // Removed by you elsewhere (the desktop app, another phone), or with no one to name, while open: back to the list, as
  // nothing is left to show. A tick later, never in the commit that removed it.
  const byOther = deletedBy !== undefined && (me === undefined || deletedBy.personId !== me);
  const gone = slice?.projectsLoaded === true && project === undefined && !byOther;
  const putAway = isPutAway(project, byOther);
  useEffect(() => {
    if (!gone) return;
    const timer = setTimeout(() => {
      if (navigation.canGoBack()) navigation.goBack();
    }, 0);
    return () => clearTimeout(timer);
  }, [gone, navigation]);

  const link = linkStatus(hub);
  // "Connecting…", "Updating…" while the hub restarts for an update, or nothing for a restart's first seconds (hubWord.ts).
  const linkWord = useHubWord().word;
  // Bots aren't tied to a machine, so no "on <machine>" subtitle at rest.
  const quiet = run === "blocked" ? blockedStatus(slice?.leadActivity) : undefined;
  // Not while its lead moved to fleetd's computers: it answers from there.
  const machineOffline = slice?.machineOffline === true;
  const needs = useHubSelect((s) => needsMe(s, chatKey));
  const agents = useHubSelect((s) => s.running[chatKey]);
  const stopped = useHubSelect((s) => stoppedOf(s.chatStates[chatKey]) !== undefined) === true;
  const { text: status, busy } = chatStatus({ link, linkWord: linkWord?.text, working, start: leadStart(working, slice?.leadActivity), machineOffline, ours: slice?.ours === true, waitsOnMe: needs === true, stopped, agents, quiet });
  // Its bot: done a moment after the lead's turn ends, as the desktop's chat title.
  const bot = useBot(chatKey, useJustDone(working));
  const openInfo = useCallback(() => {
    if (!byOther) navigation.navigate("ChatInfo", { screen: "Info", params: { key: chatKey } });
  }, [navigation, chatKey, byOther]);
  // iOS's bar, in the Duo's side-strip poses only: its Back and Info in the strip, the title in it as on Android. Beside
  // the list (the Duo unfolded) no Info stands apart in the strip, a pane away from the chat: the title capsule opens it,
  // with Messages' chevron, as Messages' does there.
  useLayoutEffect(() => {
    if (Platform.OS !== "ios") return;
    navigation.setOptions(
      inStrip
        ? stripBar(
            t,
            () => <ChatTitle chatKey={chatKey} picture={project} bot={bot} title={title} status={status} busy={busy} onStop={titleStop} strip={strip} more={wide} onPress={openInfo} />,
            wide ? undefined : openInfo,
            showListButton,
          )
        : { headerShown: false },
    );
  }, [navigation, chatKey, inStrip, stripLeft, stripRight, t, title, status, busy, project?.avatar, bot, openInfo, wide, showListButton, titleStop]);
  // Android's stack draws the bar.
  useEffect(() => {
    if (Platform.OS === "ios") return;
    navigation.setOptions({
      headerTitle: () => <ChatTitle chatKey={chatKey} picture={project} bot={bot} title={title} status={status} busy={busy} onStop={titleStop} onPress={openInfo} />,
      title,
    });
    // A picture set or removed (here or on another device) draws the header again: its id is all that changes.
  }, [navigation, chatKey, title, status, busy, project?.avatar, bot, openInfo, titleStop]);

  const list = useRef<FlatList<ThreadRow>>(null);
  const [composerHeight, setComposerHeight] = useState(() => initialComposerHeight(insets.bottom));
  // What you're writing here is the composer's (its draft, drafts.ts), so a letter typed draws the composer, not the
  // thread; a bubble's Reply sets the draft's quote, and a send brings it.
  const [selecting, setSelecting] = useState<string | null>(null);
  const [image, setImage] = useState<OpenedImage | null>(null);
  const [lit, setLit] = useState<string | null>(null);
  // The thread's height, and what of it shows between the bar over it and the composer.
  const [height, setHeight] = useState(0);
  const room = height - top - composerHeight;

  // The keyboard covers the home indicator's inset, which the composer keeps clear when it's down: up, the composer
  // sits a step above it, and the thread's newest end is that much less than the keyboard above where it was.
  const lift = Math.max(insets.bottom - space.sm, 0);
  const keyboard = useReanimatedKeyboardAnimation();
  // The list is upside down, its newest end at 0, or under the keyboard's padding (before 0) while it's up. Android's
  // padding moves the rows itself: its newest end stays 0.
  const newestEnd = () => (Platform.OS === "android" ? 0 : -Math.max(0, -keyboard.height.value - lift));
  const toNewest = () => list.current?.scrollToOffset({ offset: newestEnd(), animated: !reduce });
  // Back to the newest from anywhere: from a window far back, the chat's own newest end comes in its place, at once.
  const backToNewest = () => {
    if (opening === undefined) return toNewest();
    closeWindow();
    setAwayFrom(null);
    setHeldAt(null);
    requestAnimationFrame(() => list.current?.scrollToOffset({ offset: newestEnd(), animated: false }));
  };

  const newestSeq = useMemo(() => arrivalItems.reduce((n, i) => Math.max(n, i.message?.seq ?? 0), 0), [arrivalItems]);
  // Scrolled away from the newest end at all: the seq it was at. The rows hold still there (holdFrom), so a reply lands
  // under the view, and the button down shows to count it, however close to the end the reader is.
  const [heldAt, setHeldAt] = useState<number | null>(() => (reopened !== undefined && reopened.offset > AT_NEWEST ? newestSeq : null));
  // Scrolled away from the newest past AWAY: the seq it was at (where the hold started), so the button down counts what
  // came since.
  const [awayFrom, setAwayFrom] = useState<number | null>(() => (reopened !== undefined && reopened.offset > AWAY ? newestSeq : null));
  // In a window far back, the lead's messages that came since it opened count instead.
  const windowFrom = useRef<number | null>(null);
  if (win !== undefined) windowFrom.current ??= chatState?.lastSeq ?? newestSeq;
  // A window that joined the chat as it was read on: the rows keep their place as the chat's newer ones come in under
  // them, and the button down counts what came since it opened, as if the chat had been scrolled up to there.
  const hadWindow = useRef(false);
  const joining = hadWindow.current && win === undefined && !closing.current;
  hadWindow.current = win !== undefined;
  if (win === undefined) closing.current = false;
  // Closed, it counts from nothing: the next window starts its own.
  if (win === undefined && !joining) windowFrom.current = null;
  const heldFrom = win === undefined ? newestSeq : (windowFrom.current ?? newestSeq);
  const sinceWindow = useMemo(() => (win === undefined ? 0 : chat.messages.filter((m) => m.author !== "human" && m.seq > (windowFrom.current ?? Infinity)).length), [win, chat.messages]);
  const cameSince = win === undefined ? arrivedSince(items, awayFrom ?? heldAt) : sinceWindow;
  // Nothing new below while near the newest end: no button down, and what came in is read. A window far back is never
  // at the newest end.
  const atNewest = win === undefined && awayFrom === null && cameSince === 0;
  // A reply sent from up the thread: the button down says it went, until the lead answers it or the reader goes down.
  // Counted from the seq it was sent at, so each reply in a row says so, whatever count the one before left.
  const [sentFrom, setSentFrom] = useState<number | null>(null);
  const sinceSent = useMemo(() => (sentFrom === null ? 0 : chat.messages.filter((m) => m.author !== "human" && m.seq > sentFrom).length), [sentFrom, chat.messages]);
  if (sentFrom !== null && !sentSays(atNewest, sinceSent)) setSentFrom(null);
  const sentUp = sentFrom !== null;
  // Where it's scrolled to, and how far it goes, for the status bar's tap: the length as the content grows (a chat
  // opened at its newest end never scrolls, and older pages come in without a scroll).
  const scrolled = useRef({ y: 0, length: 0, at: 0 });
  const relayRows = useRef(new Map<string, HostInstance>());
  const relayShift = useRef<{ key: string; open: boolean; y: number; origin: number; lastOrigin: number; atNewest: boolean; until: number } | null>(null);
  const [contentHeight, setContentHeight] = useState(0);
  const filledFrom = useRef<string | undefined>(undefined);
  const drawn = useRef({ shown: false, page: false, sends: -1 });
  const onContentSize = (_width: number, length: number) => {
    scrolled.current = { ...scrolled.current, length };
    setContentHeight((prev) => (Math.abs(prev - length) < 1 ? prev : length));
    const shift = relayShift.current;
    if (shift !== null) {
      if (Date.now() > shift.until) relayShift.current = null;
      else if (!shift.open && shift.atNewest) {
        list.current?.scrollToOffset({ offset: newestEnd(), animated: false });
      } else {
        const node = relayRows.current.get(shift.key);
        const place = node === undefined ? undefined : placeOf(node);
        if (place !== undefined) {
          const to = relayToggleOffset(shift, place.y, newestEnd(), place.content, place.visible);
          shift.lastOrigin = place.y;
          if (to !== undefined) list.current?.scrollToOffset({ offset: to, animated: false });
        }
      }
    }
    if (newestFirst.length > 0) markFirstScreenPainted();
    if (perfOn) chatDrawn(drawn.current, chatKey, chat, newestFirst.length, sends?.length ?? 0);
  };
  // If the loaded page folds shorter than the screen (e.g. mostly folded bot-to-bot runs) while older messages exist,
  // FlatList's onEndReached may not fire on its own; fetch older pages until the viewport is filled.
  const oldestSeq = chat.messages[0]?.seq;
  useEffect(() => {
    if (oldestSeq === undefined) return;
    const mark = `${chatKey}:${String(oldestSeq)}`;
    if (filledFrom.current === mark) return;
    if (!needsOlderToFill(contentHeight, height, chat, win !== undefined || olderError !== undefined)) return;
    filledFrom.current = mark;
    void session.loadOlder(chatKey);
  }, [contentHeight, height, chat.loaded, chat.hasOlder, chat.loadingOlder, win, olderError, oldestSeq, session, chatKey]);
  // Set by a send until the thread reaches the newest end, or the reader takes it with a drag.
  const following = useRef(false);
  const onScroll = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    scrolled.current = { y: e.nativeEvent.contentOffset.y, length: e.nativeEvent.contentSize.height, at: Date.now() };
    // How far from the newest end, wherever the keyboard puts it.
    const y = e.nativeEvent.contentOffset.y - newestEnd();
    // In a window far back, the cache keeps the newest end: opened again, the chat lands as it always does.
    session.scrolledTo(chatKey, { offset: win !== undefined || y < AWAY / 3 ? 0 : Math.round(y) });
    // On its way to the newest end after a send: its own glide down is no reason to hold the rows still again, which
    // would stop it short as your message went in, under the composer.
    if (following.current) {
      if (y > AT_NEWEST) return;
      following.current = false;
    }
    if (y > AWAY && awayFrom === null) setAwayFrom(heldAt ?? heldFrom);
    else if (y < AWAY / 3 && awayFrom !== null) setAwayFrom(null);
    if (y > AT_NEWEST && heldAt === null) setHeldAt(heldFrom);
    else if (y <= AT_NEWEST && heldAt !== null) setHeldAt(null);
  };
  // A card's field with the keyboard up: in view with its answers, once the keyboard and iOS have moved the thread.
  const typing = useRef<TypedCard | null>(null);
  const [typedWait] = useState(oneWait);
  const frame = useRef<ComponentRef<typeof View>>(null);
  const threadRoom = useRef({ top: 0, end: 0 });
  threadRoom.current = { top, end: height - composerHeight };
  const showTyped = useCallback(() => {
    const at = typing.current;
    const field = at?.field.current?.getBoundingClientRect();
    const card = at?.card.current?.getBoundingClientRect();
    const thread = frame.current?.getBoundingClientRect();
    if (field === undefined || card === undefined || thread === undefined) return;
    const up = dockShift(keyboard.height.value, lift);
    // Android measures the rows without the keyboard's padding, which is drawn over their layout.
    const unseen = Platform.OS === "android" ? up : 0;
    const over = { top: thread.top + threadRoom.current.top + space.sm, end: thread.top + threadRoom.current.end + up };
    // The whole card where it fits, its question too.
    const start = card.bottom - card.top <= over.end - over.top ? card.top : field.top;
    const to = typedOffset(scrolled.current.y, newestEnd(), { start: start + unseen, end: card.bottom + unseen }, over);
    if (to !== undefined) list.current?.scrollToOffset({ offset: to, animated: !reduce });
  }, [keyboard, lift, reduce]);
  const onTyping = useCallback((card: TypedCard | null) => {
    typing.current = card;
    if (card === null) typedWait.clear();
    else typedWait.after(TYPED_MS, showTyped);
  }, [showTyped, typedWait]);
  useEffect(() => {
    const shown = KeyboardEvents.addListener("keyboardDidShow", () => typedWait.after(TYPED_MS / 4, showTyped));
    return () => {
      shown.remove();
      typedWait.clear();
    };
  }, [showTyped, typedWait]);
  // The status bar's tap goes a screen older, as chat apps' does, never to the newest end.
  const olderByAScreen = () => {
    following.current = false;
    const { y, length } = scrolled.current;
    list.current?.scrollToOffset({ offset: olderOffset(y, length, room, height), animated: !reduce });
  };

  // Read is what you've seen: the newest message on screen once the chat has landed where it opens, and everything at
  // the newest end. Not while the app is away or another screen covers the chat (Info, a live screen).
  const focused = useIsFocused();
  // Another screen over the chat takes the keyboard down, and the thread keeps the room it made for it: back at the
  // newest end, it is put there again. Not as it first opens: it lands by itself then.
  const covered = useRef(false);
  const holding = useRef(false);
  holding.current = heldAt !== null;
  useEffect(() => {
    if (!focused) {
      covered.current = true;
      return Keyboard.dismiss();
    }
    if (!covered.current) return;
    covered.current = false;
    const back = requestAnimationFrame(() => {
      const offset = returnOffset(scrolled.current.y, newestEnd(), holding.current);
      if (offset !== undefined) list.current?.scrollToOffset({ offset, animated: false });
    });
    return () => cancelAnimationFrame(back);
  }, [focused]);
  const [active, setActive] = useState(AppState.currentState === "active");
  useEffect(() => {
    const sub = AppState.addEventListener("change", (s) => setActive(s === "active"));
    return () => sub.remove();
  }, []);
  const [placed, setPlaced] = useState(reopened !== undefined);
  const drawerOpenRef = useRef(drawer?.isOpen() === true);
  const reading = placed && focused && active;
  const lastSeq = chatState?.lastSeq;
  useEffect(() => {
    if (reading && !drawerOpenRef.current && session.openKey === chatKey && atNewest && lastSeq !== undefined && chat.loaded) {
      dispatchPrefs({ t: "read", key: chatKey, seq: lastSeq });
    }
  }, [reading, atNewest, lastSeq, chat.loaded, chatKey, session]);
  const onScreen = useRef<readonly ThreadRow[]>([]);
  const seen = useRef({ reading, chatKey, windowed: win !== undefined, atNewest, lastSeq, loaded: chat.loaded });
  seen.current = { reading, chatKey, windowed: win !== undefined, atNewest, lastSeq, loaded: chat.loaded };
  const readSeen = useCallback(() => {
    if (drawerOpenRef.current || session.openKey !== seen.current.chatKey) return;
    const seq = seenSeq(onScreen.current);
    if (seen.current.reading && seq !== undefined) dispatchPrefs({ t: "read", key: seen.current.chatKey, seq });
  }, [session]);
  // Pause mark-as-read while the swipe-aside drawer covers this chat, and flush reads only when returning to this
  // chat — without re-rendering Chat or its FlatList on drawer motion.
  useEffect(() => {
    drawerOpenRef.current = drawer?.isOpen() === true;
    if (drawer === null) return;
    return drawer.subscribeOpen((open, leaving) => {
      drawerOpenRef.current = open;
      if (!open && !leaving && session.openKey === seen.current.chatKey) {
        readSeen();
        const s = seen.current;
        if (s.reading && s.atNewest && s.lastSeq !== undefined && s.loaded) dispatchPrefs({ t: "read", key: s.chatKey, seq: s.lastSeq });
      }
    });
  }, [drawer, readSeen, session]);
  // FlatList takes these once.
  const onViewable = useRef(({ viewableItems }: { viewableItems: ListViewToken[] }) => {
    onScreen.current = viewableItems.map((v) => v.item as ThreadRow);
    // What shows, for the cache: the thread opens on it again after the app is closed.
    const rows = viewableItems.reduce((n, v) => Math.max(n, (v.index ?? 0) + 1), 0);
    const seqs = onScreen.current.flatMap((r) => (r.t === "item" && r.item.message !== undefined ? [r.item.message.seq] : []));
    if (rows > 0 && !seen.current.windowed) session.scrolledTo(seen.current.chatKey, { rows, oldestSeq: seqs.length === 0 ? undefined : Math.min(...seqs) });
    readSeen();
  }).current;
  const viewability = useRef({ itemVisiblePercentThreshold: 60, minimumViewTime: 300 }).current;
  useEffect(() => {
    if (reading) readSeen();
  }, [reading, readSeen]);

  // Scrolling to a row, at `viewPosition` of what shows between the bar and the composer, or starting just under the
  // bar if it's the hit and taller than that (chatView aimOf). A row not drawn yet is gone to roughly, then again until
  // it is; `done` once it's there.
  const aim = useRef<{ viewPosition: number; animated: boolean; tries: number; reached: number; done: (() => void) | undefined } | null>(null);
  const aimAt = (index: number, a: NonNullable<typeof aim.current>) => {
    const tries = a.tries;
    const row = newestFirst[index];
    const length = row?.t === "item" && row.item.message?.messageId === hit.current?.id ? hit.current?.length : undefined;
    list.current?.scrollToIndex({ index, animated: a.animated, ...aimOf(a.viewPosition, length, height, top, composerHeight) });
    // It didn't fail (onScrollToIndexFailed counts a try): there.
    if (a.tries === tries) requestAnimationFrame(() => a.done?.());
  };
  const scrollToRow = (find: (r: ThreadRow) => boolean, viewPosition: number, animated = !reduce, done?: () => void) => {
    const at = newestFirst.findIndex(find);
    if (at < 0) return false;
    aim.current = { viewPosition, animated, tries: 0, reached: -1, done };
    aimAt(at, aim.current);
    return true;
  };

  // Opened with unread messages: land on the first of them, its bar just under the bar over the thread, rather than at
  // the very bottom. Opened at a message (a search hit) or an approval (its notification tapped, again too, while the
  // chat is open): land on it, lit, reading older pages first while the approval's card is further back than them. A
  // chat's notification tapped while it's open: its newest. The thread stays hidden for the moment it moves, so the
  // newest end doesn't show first.
  const { messageId, requestId, tap } = route.params;
  // The message it lands on, measured as it's drawn, for aimOf.
  const hitId = useMemo(() => messageId ?? (requestId === undefined ? undefined : cardOf(items, requestId)), [messageId, requestId, items]);
  const hit = useRef<{ id: string; length: number } | null>(null);
  // Opened again where it was left: it has landed already.
  const landed = useRef<string | null>(reopened === undefined ? null : `${messageId ?? ""} ${requestId ?? ""} ${String(tap ?? 0)}`);
  const [moving, setMoving] = useState(false);
  // The unread bar, drawn in the thread's first rows, and where the thread opens to show it.
  const unreadBar = useRef<HostInstance | null>(null);
  const markUnread = useCallback((v: HostInstance | null) => {
    unreadBar.current = v;
  }, []);
  const [landAt, setLandAt] = useState<number | null>(null);
  const [firstRows] = useState(() => {
    const at = newestFirst.findIndex((r) => r.t === "unread");
    return at < 0 ? INITIAL_ROWS : Math.max(INITIAL_ROWS, at + INITIAL_ROWS);
  });
  useLayoutEffect(() => {
    const wanted = `${messageId ?? ""} ${requestId ?? ""} ${String(tap ?? 0)}`;
    if (landed.current === wanted) return;
    // Opened with unread messages its last-known ones hold, back to one already read: their bar is measured as it is
    // first drawn, and the thread opens there in that same frame, before the chat's page comes, rather than at the
    // newest end and then moving. A kept run that is all unread doesn't hold where they start: its page is waited for.
    if (landed.current === null && messageId === undefined && requestId === undefined && unreadFrom !== undefined && unreadBar.current !== null && newestFirst.findIndex((r) => r.t === "unread") >= 6 && barHeld(items, unreadFrom)) {
      const place = placeOf(unreadBar.current);
      if (place !== undefined) {
        landed.current = wanted;
        setLandAt(offsetTo(place.y, place.length, 1, place.visible, place.content, top, composerHeight));
        setPlaced(true);
        setAwayFrom(unreadFrom);
        return;
      }
    }
    if (!chat.loaded) return;
    // The page around it is on its way: landed on once it comes.
    if (messageId !== undefined && opening?.at === messageId && farOpening(opening)) return;
    if (newestFirst.length === 0) {
      landed.current = wanted;
      setPlaced(true);
      return;
    }
    const found = landingOf(items, { messageId, requestId }, { hasOlder: chat.hasOlder, failed: chat.error !== undefined || olderError !== undefined });
    if (found === "older") {
      if (!chat.loadingOlder) void session.loadOlder(chatKey);
      return;
    }
    // Further back than the chat holds: the page around it is read, then landed on as it comes (chatView.ts). One that
    // can't be read lands nowhere, as one gone from the chat.
    const step = found === undefined ? "land" : farStep(chat, opening, found, items.some((i) => i.message?.messageId === found));
    // The chat's own messages have it, a window's don't: the window goes.
    if (step === "close") return closeWindow();
    if (step === "open" && found !== undefined) return void session.openAround(chatKey, found);
    if (step === "wait") return;
    if (step === "failed") {
      closeWindow();
      haptics.warning();
      Alert.alert("The message didn't open", farFailure(opening));
    }
    // Landed on in a window just read: drawn there at once, as the thread around it is new.
    const fresh = found !== undefined && win?.at === found;
    const target = found;
    if (target !== undefined) {
      const run = foldedRunOf(newestFirst, target, openRuns);
      if (run !== undefined) {
        openRelayRun(run);
        return;
      }
    }
    const first = landed.current === null;
    landed.current = wanted;
    if (target === undefined && !first) {
      setAwayFrom(null);
      toNewest();
      return;
    }
    const at = target !== undefined ? newestFirst.findIndex((r) => r.t === "item" && r.item.message?.messageId === target) : newestFirst.findIndex((r) => r.t === "unread");
    // Unread near the bottom already: nothing to jump to. A hit is gone to wherever it is, as newer rows or its own
    // length can leave it under the bar at the newest end.
    if (at < 0 || (target === undefined && at < 6)) {
      setPlaced(true);
      return;
    }
    if (first || fresh) setMoving(true);
    setTimeout(() => {
      const there = () => {
        setMoving(false);
        setPlaced(true);
      };
      const find = (r: ThreadRow) => (target !== undefined ? r.t === "item" && r.item.message?.messageId === target : r.t === "unread");
      if (!scrollToRow(find, target !== undefined ? 0.5 : 1, !first && !fresh && !reduce, there)) there();
      if (target !== undefined) setLit(target);
      else if (unreadFrom !== undefined) setAwayFrom(unreadFrom);
    }, 50);
  }, [messageId, requestId, tap, unreadFrom, chat.loaded, opening, newestFirst, items, top, composerHeight, chat.hasOlder, chat.error, olderError, chat.loadingOlder, session, chatKey, win?.at, reduce, openRuns]);
  // Never hidden for long, wherever it got to.
  useEffect(() => {
    if (!moving) return;
    const timer = setTimeout(() => {
      setMoving(false);
      setPlaced(true);
    }, 1000);
    return () => clearTimeout(timer);
  }, [moving]);
  useEffect(() => {
    if (lit === null) return;
    const timer = setTimeout(() => setLit(null), 1600);
    return () => clearTimeout(timer);
  }, [lit]);

  // Holding still: scrolled up, what you read stays where it is while replies come and stream in under it; at the
  // newest end, a long reply is followed until its first line reaches the bar, then held there, as ChatGPT holds one,
  // and the button down counts on. Each by maintainVisibleContentPosition, on the first row that should keep its place.
  const streamAt = streamingAt(newestFirst);
  const [tall, setTall] = useState(false);
  useEffect(() => {
    if (streamAt === undefined) setTall(false);
  }, [streamAt]);
  const [relayHold, setRelayHold] = useState<number | null>(null);
  const relayToggle = useRef({ frame: 0, clear: 0 });
  useEffect(
    () => () => {
      cancelAnimationFrame(relayToggle.current.frame);
      cancelAnimationFrame(relayToggle.current.clear);
    },
    [],
  );
  // In a window far back every row keeps its place too, as newer pages come in under it.
  const held = holdFrom(heldAt !== null || awayFrom !== null || win !== undefined || joining, tall, streamAt, relayHold ?? undefined);
  useEffect(() => {
    if (!joining) return;
    const from = windowFrom.current;
    if (from !== null) setHeldAt((h) => h ?? from);
  }, [joining]);
  const hold = useMemo(() => (held === undefined ? undefined : { minIndexForVisible: held }), [held]);
  // At the newest end the rows make room for a new bubble, or the reply growing, on its spring, as it rides up with
  // them. Not while held still, before the first live page is in, or while the drawer sheet is closing: otherwise
  // switching chats or reconciling cached history would slide rows vertically during the close motion.
  const [glideSettled, setGlideSettled] = useState(false);
  useEffect(() => {
    if (glideSettled || !chat.loaded) return;
    let raf = 0;
    const arm = () => {
      if (raf !== 0) return;
      raf = requestAnimationFrame(() => setGlideSettled(true));
    };
    if (drawer === null || !drawer.isActive()) {
      arm();
      return () => {
        if (raf !== 0) cancelAnimationFrame(raf);
      };
    }
    const off = drawer.subscribeActive((active) => {
      if (!active) arm();
    });
    return () => {
      off();
      if (raf !== 0) cancelAnimationFrame(raf);
    };
  }, [glideSettled, chat.loaded, drawer]);
  const spring = glideOf(newestFirst);
  const rowsGlide = useMemo(() => glide(spring), [spring]);
  const glideEnabled = shouldGlideRows({ reduce, held: hold !== undefined, loaded: chat.loaded, settled: glideSettled });

  // What you send shows at once, as in Messages, at the newest end; a reply from further up keeps the place, so the
  // next older bubble can be answered too. A quick answer leaves the composer's banner for what you type.
  const send = (body: string, files: readonly AttachmentRef[] = [], reply?: DraftReply, pending?: PendingFiles, mentions?: readonly DraftMention[], chips?: readonly DraftChip[]) => {
    const out = outgoing(body, pending?.count ?? files.length, reply);
    if (out === null) return;
    const mentionInputs = mentions !== undefined && mentions.length > 0 ? toMentionInputs(mentions) : undefined;
    const optimisticMentions = mentions !== undefined && mentions.length > 0 ? toOptimisticMentions(mentions) : undefined;
    // A file still uploading: the message shows as sending with what's up, and goes once the rest are; one that fails
    // takes it back (the composer has put it in the box again).
    const go = () => {
      const extra = {
        attachments: files,
        replyTo: out.replyTo,
        ...(chips?.length ? { chips: shiftSpans(chips, out.text.length - body.trimEnd().length) } : {}),
        ...(mentionInputs === undefined || mentionInputs.length === 0 ? {} : { mentions: mentionInputs }),
        ...(optimisticMentions === undefined || optimisticMentions.length === 0 ? {} : { optimisticMentions }),
      };
      if (pending === undefined) return session.send(chatKey, out.text, extra);
      const id = session.hold(chatKey, out.text, extra);
      void pending.files.then((all) => (all === undefined ? session.discard(chatKey, id) : all === "left" ? session.cut(chatKey, id) : session.release(chatKey, id, all)));
    };
    // A reply from further up goes in under the view, held still there, and the button down shows to go to it.
    if (sendStays(out.replyTo !== undefined, heldAt !== null || awayFrom !== null || opening !== undefined)) {
      setAwayFrom((a) => a ?? heldAt ?? heldFrom);
      setSentFrom(chatState?.lastSeq ?? newestSeq);
      go();
      return;
    }
    const wasHeld = hold !== undefined;
    const far = opening !== undefined;
    setAwayFrom(null);
    setHeldAt(null);
    following.current = true;
    // It goes at the newest end: a window far back makes way for it.
    if (far) closeWindow();
    // Already at the newest end with no hold active: dispatch synchronously for instant bubble appearance and zero frame lag.
    if (!wasHeld && !far) {
      go();
      if (scrolled.current.y - newestEnd() > AT_NEWEST) toNewest();
      else following.current = false;
      return;
    }
    // In a frame, once the hold above is off: on, the list would keep its place as your message went in under it.
    requestAnimationFrame(() => {
      go();
      if (far) list.current?.scrollToOffset({ offset: newestEnd(), animated: false });
      else toNewest();
      // Already there, no glide comes to end the follow.
      if (scrolled.current.y - newestEnd() <= AT_NEWEST) following.current = false;
    });
  };

  // What the actions read, as of the last draw.
  const now = useRef({ items, newestFirst, openRuns, heldFrom, title, send, scrollToRow, chatKey, closeWindow, beside });
  now.current = { items, newestFirst, openRuns, heldFrom, title, send, scrollToRow, chatKey, closeWindow, beside };
  // A jump to a message further back than the chat holds: made once the thread has drawn it (the
  // page around it read first, chatView.ts FarWindow). One that can't be read is said, and the thread stays where it was.
  const jumping = useRef<string | null>(null);
  useEffect(() => {
    const to = jumping.current;
    if (to === null) return;
    const far = opening?.at === to;
    if (far && farOpening(opening)) return;
    const run = foldedRunOf(newestFirst, to, openRuns);
    if (run !== undefined) {
      openRelayRun(run);
      return;
    }
    jumping.current = null;
    const there = () => setMoving(false);
    if (scrollToRow((r) => r.t === "item" && r.item.message?.messageId === to, 0.5, !far && !reduce, far ? there : undefined)) return void setLit(to);
    setMoving(false);
    if (!far) return;
    closeWindow();
    haptics.warning();
    Alert.alert("The message didn't open", farFailure(opening));
  }, [opening, newestFirst, openRuns, reduce, closeWindow]);

  const actions = useMemo(
    (): ThreadActions => ({
      closed: putAway,
      reply: (r) => {
        haptics.tap();
        changeDraft(now.current.chatKey, (d) => ({ ...d, reply: { id: r.id, part: r.part, who: r.who, quote: r.quote } }));
      },
      selectText: setSelecting,
      openImage: setImage,
      jumpTo: (messageId) => {
        const run = foldedRunOf(now.current.newestFirst, messageId, now.current.openRuns);
        if (run !== undefined) {
          jumping.current = messageId;
          openRelayRun(run);
          return;
        }
        if (now.current.scrollToRow((r) => r.t === "item" && r.item.message?.messageId === messageId, 0.5)) return setLit(messageId);
        const key = now.current.chatKey;
        const chat = session.state.chats[key];
        jumping.current = messageId;
        // Held by the chat but not shown (a window is): the window goes, and the thread draws it.
        if (chat !== undefined && holds(chat, messageId)) return now.current.closeWindow();
        // Further back: hidden while the thread around it comes in, then drawn there at once.
        setMoving(true);
        void session.openAround(key, messageId);
      },
      whoWrote: (messageId) => {
        const found = now.current.items.find((i) => i.id === messageId);
        if (found?.author !== "human") return now.current.title;
        const p = found.message?.person;
        return p !== undefined && me !== undefined && p.personId !== me ? p.name : "You";
      },
      answer: (text, target) => now.current.send(text, [], { ...target, quote: "" }),
      openSkill: (name) => {
        haptics.tap();
        // Its Info screen under it, with its key: `initial: false` would make one without.
        const key = now.current.chatKey;
        navigation.navigate("ChatInfo", { state: { index: 1, routes: [{ name: "Info", params: { key } }, { name: "Skill", params: { key, origin: "project", name } }] } });
      },
      openArtifact: (name, version, other) => {
        haptics.tap();
        const key = other ?? now.current.chatKey;
        navigation.navigate("ChatInfo", { state: { index: 1, routes: [{ name: "Info", params: { key } }, { name: "Artifact", params: { key, name, version } }] } });
      },
      openPr: (repo, number, title) => {
        haptics.tap();
        const key = now.current.chatKey;
        navigation.navigate("ChatInfo", { state: { index: 1, routes: [{ name: "Info", params: { key } }, { name: "Pr", params: { key, repo, number, title } }] } });
      },
      openInfo: () => {
        haptics.tap();
        navigation.navigate("ChatInfo", { screen: "Info", params: { key: now.current.chatKey } });
      },
      openMemory: () => {
        haptics.tap();
        const key = now.current.chatKey;
        navigation.navigate("ChatInfo", { state: { index: 1, routes: [{ name: "Info", params: { key } }, { name: "Memory", params: { key } }] } });
      },
      dismiss:
        canDismiss && !putAway
          ? (messageId, part) =>
              void session.call("chat_ask_dismiss", { projectRef: refOf(now.current.chatKey), messageId, part }).then((r) => {
                if (r.ok) return haptics.success();
                haptics.warning();
                Alert.alert("Couldn’t dismiss that question", errorWords(r.error));
              })
          : undefined,
      pin: canPin
        ? (messageId, on) => {
            haptics.tap();
            void session.pinMessage(now.current.chatKey, messageId, on).then((r) => {
              if (r.ok) return announce(on ? "Pinned" : "Unpinned");
              haptics.warning();
              Alert.alert(on ? "The message wasn't pinned" : "The message wasn't unpinned", r.error.message);
            });
          }
        : undefined,
      openBot: (targetKey, targetMessageId) => {
        if (targetKey === now.current.chatKey) {
          if (targetMessageId !== undefined) {
            const run = foldedRunOf(now.current.newestFirst, targetMessageId, now.current.openRuns);
            if (run !== undefined) {
              jumping.current = targetMessageId;
              openRelayRun(run);
              return;
            }
            if (now.current.scrollToRow((r) => r.t === "item" && r.item.message?.messageId === targetMessageId, 0.5)) return setLit(targetMessageId);
            const chatNow = session.state.chats[targetKey];
            jumping.current = targetMessageId;
            if (chatNow !== undefined && holds(chatNow, targetMessageId)) return now.current.closeWindow();
            setMoving(true);
            void session.openAround(targetKey, targetMessageId);
          }
          return;
        }
        haptics.tap();
        const split = now.current.beside;
        if (split !== null) split.open(targetKey, targetMessageId);
        else navigation.navigate("Chat", { key: targetKey, ...(targetMessageId === undefined ? {} : { messageId: targetMessageId, tap: Date.now() }) });
      },
      openMention: (mention) => {
        if (mention.kind === "bot" && mention.chatKey !== undefined) {
          if (mention.chatKey === now.current.chatKey) return;
          haptics.tap();
          const split = now.current.beside;
          if (split !== null) split.open(mention.chatKey);
          else navigation.navigate("Chat", { key: mention.chatKey });
        }
      },
      markRelayRun: (key, node) => {
        if (node === null) relayRows.current.delete(key);
        else relayRows.current.set(key, node);
      },
      toggleRelayRun: (run, open) => {
        cancelAnimationFrame(relayToggle.current.frame);
        cancelAnimationFrame(relayToggle.current.clear);
        const at = now.current.newestFirst.findIndex((r) => r.t === "relayRun" && r.run.key === run.key);
        const node = relayRows.current.get(run.key);
        const place = node === undefined ? undefined : placeOf(node);
        if (!open) {
          setRelayHold(null);
          const atNewestRow = at >= 0 && now.current.newestFirst[0]?.id === run.ids[run.ids.length - 1];
          relayShift.current =
            atNewestRow || place !== undefined
              ? { key: run.key, open: false, y: scrolled.current.y, origin: place?.y ?? 0, lastOrigin: place?.y ?? 0, atNewest: atNewestRow, until: Date.now() + 400 }
              : null;
          if (atNewestRow) {
            setHeldAt(null);
            setAwayFrom(null);
          }
          setRelayRunOpen(run, false);
          if (atNewestRow) {
            relayToggle.current.clear = requestAnimationFrame(() => list.current?.scrollToOffset({ offset: newestEnd(), animated: false }));
          }
          return;
        }
        if (at < 0) {
          relayShift.current = null;
          setRelayRunOpen(run, true);
          return;
        }
        // Snapshot the toggle row's pre-open origin (distance from the newest end) so every batch of expanded rows
        // below it shifts offset by the toggle row's actual move, ignoring older pages arriving above the toggle.
        relayShift.current =
          place === undefined
            ? null
            : { key: run.key, open: true, y: scrolled.current.y, origin: place.y, lastOrigin: place.y, atNewest: false, until: Date.now() + 1000 };
        // Arm maintainVisibleContentPosition on the fixed-height toggle row for one frame before expanding so its
        // first layout pass also holds the toggle line without a frame of drift.
        setRelayHold(at);
        relayToggle.current.frame = requestAnimationFrame(() => {
          setHeldAt((h) => h ?? now.current.heldFrom);
          setRelayRunOpen(run, true);
          relayToggle.current.clear = requestAnimationFrame(() => setRelayHold(null));
        });
      },
    }),
    [navigation, session, canPin, canDismiss, putAway],
  );
  const simpleMode = project?.simpleMode === true;
  // The reply streaming in is measured, to know when its first line reaches the bar.
  const measureStream = useCallback((e: LayoutChangeEvent) => {
    if (room > 0 && e.nativeEvent.layout.height >= room) setTall(true);
  }, [room]);
  const measureHit = useCallback((e: LayoutChangeEvent) => {
    if (hitId !== undefined) hit.current = { id: hitId, length: e.nativeEvent.layout.height };
  }, [hitId]);
  const renderRow = useCallback(
    ({ item: row, index: at }: { item: ThreadRow; index: number }) => (
      <RowView
        row={row}
        chatKey={chatKey}
        title={title}
        project={project}
        simple={simpleMode}
        me={me}
        canAnswer={row.t === "item" ? openAsks.get(row.item.id) : undefined}
        asks={row.t === "item" ? openWords.get(row.item.id) : undefined}
        actions={actions}
        lit={row.t === "item" && row.item.message?.messageId !== undefined && row.item.message.messageId === lit}
        pinned={row.t === "item" && row.item.message !== undefined && pinned.has(row.item.message.messageId)}
        enter={row.t === "item" ? entering.get(rowKeyOf(row.item)) : undefined}
        reduce={reduce}
        mark={row.t === "unread" ? markUnread : undefined}
        onLayout={at === streamAt ? measureStream : row.t === "item" && hitId !== undefined && row.item.message?.messageId === hitId ? measureHit : undefined}
      />
    ),
    [chatKey, title, project, simpleMode, me, openAsks, openWords, actions, lit, pinned, entering, reduce, streamAt, measureStream, hitId, measureHit, markUnread],
  );

  // Bots and teammates who can be `@mentioned` in this chat, read when the hub serves `chat_mentions` and refreshed
  // only when the workspace's bot roster (keys/titles) actually changes, never on other bots' lastActivityAt ticks.
  const canMention = mentionsSupported(hub);
  const projectRosterKey = useHubSelect((s) => {
    const ps = s.projects;
    if (ps === undefined) return "";
    let out = "";
    for (const k in ps) out += `${k}:${ps[k]!.title}\0`;
    return out;
  });
  const mentionablesRead = useRead(
    () => (canMention ? session.mentions(chatKey) : Promise.resolve(undefined)),
    [session, canMention, chatKey, projectRosterKey],
  );
  const mentionables = useMemo(
    () => (mentionablesRead.value?.ok === true ? mentionOptionsOf(mentionablesRead.value.output) : NO_MENTIONABLES),
    [mentionablesRead.value],
  );

  // The chat's reports, read once a lead's message links one, for its cards (LinkedReports), and again as one changes.
  const readsReports = linksReports && project !== undefined && artifactsShown(hub);
  const reports = useRead(
    () => (readsReports ? listArtifacts(session, project) : Promise.resolve(undefined)),
    [session, readsReports, project?.machineId, project?.projectId],
  );
  const reloadReports = reports.reload;
  useEffect(() => {
    if (!readsReports) return;
    const at = { machineId: project.machineId, projectId: project.projectId };
    return session.onEvent((event) => {
      if (event.type === "artifacts.changed" && touchesArtifacts(event, at)) reloadReports();
    });
  }, [session, readsReports, project?.machineId, project?.projectId, reloadReports]);
  // Until the list comes, each card is drawn from its link and holds its place; it fills in when it does.
  const reportsList = useMemo((): ReportsState => {
    if (!readsReports) return { kind: "unknown" };
    const read = reports.value;
    if (read === undefined) return { kind: "reading" };
    return read.ok ? { kind: "read", list: new Map(read.value.artifacts.map((a) => [a.name, a])) } : { kind: "unknown" };
  }, [readsReports, reports.value]);
  // An artifact link in a message opens it as its card does.
  const openLink = useCallback(
    (url: string) => {
      const to = linkTarget(url, chatKey, session.getState().projects);
      if (to !== undefined) actions.openArtifact(to.name, to.version, to.key);
      return to !== undefined;
    },
    [actions, chatKey, session],
  );
  const loading = !chat.loaded && chat.cached !== true;
  // A window's page that didn't come is said where the older ones would be, as theirs.
  const pageError = win === undefined ? olderError : opening?.error?.end === "around" ? undefined : opening?.error?.error;
  const topFade = useMemo(() => topEdgeFade(t.thread, top, insets.top), [t.thread, top, insets.top]);
  const bottomFade = useMemo(() => bottomEdgeFade(t.thread, composerHeight), [t.thread, composerHeight]);
  const renderScroll = useCallback((props: Parameters<typeof KeyboardChatScrollView>[0]) => <KeyboardChatScrollView {...props} inverted offset={lift} />, [lift]);
  const onComposerSend = useCallback(
    (text: string, files: readonly AttachmentRef[], reply: DraftReply | undefined, pending?: PendingFiles, mentions?: readonly DraftMention[], chips?: readonly DraftChip[]) =>
      now.current.send(text, files, reply, pending, mentions, chips),
    [],
  );
  const onComposerUpload = useCallback(
    (bytes: Uint8Array, name: string, mime: NonNullable<ReturnType<typeof import("../upload").mimeOf>>, progress: (done: number) => void) =>
      upload((tool, input, timeoutMs) => session.call(tool, input, timeoutMs), bytes, name, mime, progress, undefined, session.state.me),
    [session],
  );
  const ended = useCallback(() => session.state.hub.phase === "refused", [session]);
  // What to say first: in the empty chat, and under its hello until someone writes.
  const starters = useMemo(() => (putAway ? [] : chatStarters(project)), [putAway, project]);
  const sayStarter = useCallback((text: string) => now.current.send(text), []);
  const hello = !putAway && chat.loaded && !chat.hasOlder && win === undefined && !working && items.length > 0 && onlyHello(items);
  const emptyStopped = !loading && items.length === 0 && activityStatus?.stop !== undefined ? activityStatus : undefined;
  const listHeader = useMemo(
    () => (
      <View>
        {win?.hasNewer === true ? <ActivityIndicator style={styles.older} color={t.secondary} /> : null}
        {/* A cloud bot waking or transient system status under the lead's bubble, until done. */}
        {wake !== undefined || (activityStatus !== undefined && emptyStopped === undefined) ? (
          <WakeRow chatKey={chatKey} wake={wake} status={activityStatus} title={title} picture={project} />
        ) : slot.slot ? (
          <WakeSlot />
        ) : hello ? (
          <Starters starters={starters} onPick={sayStarter} style={styles.startersUnder} />
        ) : null}
        {/* The composer's room and the turn line's over it, always: the thread never moves for the line. */}
        <View style={{ height: composerHeight + TURN_BAND }} />
      </View>
    ),
    [win?.hasNewer, t.secondary, wake, activityStatus, emptyStopped, chatKey, title, project, slot.slot, composerHeight, hello, starters, sayStarter],
  );
  const listFooter = useMemo(
    () => (
      <View style={{ paddingTop: top + space.sm }}>
        {loading && items.length === 0 ? (
          <SkeletonThread />
        ) : (win === undefined ? chat.loadingOlder : win.loadingOlder) ? (
          <ActivityIndicator style={styles.older} color={t.secondary} />
        ) : pageError !== undefined ? (
          // Where the older messages would be: why they didn't come, and a tap reads them again.
          <Pressable accessibilityRole="button" accessibilityHint="Reads them again" onPress={() => void (win === undefined ? session.loadOlder(chatKey) : session.pageWindow(chatKey, opening?.error?.end === "newer" ? "newer" : "older"))} style={styles.older}>
            <Text style={[type.footnote, styles.olderError, { color: t.secondary }]}>
              {`${win === undefined ? "Older messages" : "Messages"} didn't load. ${pageError.message} `}
              <Text style={{ color: t.accent }}>Try Again</Text>
            </Text>
          </Pressable>
        ) : null}
      </View>
    ),
    [top, loading, items.length, win, chat.loadingOlder, t.secondary, t.accent, pageError, session, chatKey, opening?.error?.end],
  );
  return (
    <View ref={frame} style={[styles.fill, { backgroundColor: t.thread }]}>
      <View style={[styles.fill, { marginLeft: stripLeft, marginRight: stripRight }]}>
        <RevealArea margin={metrics.margin}>
          <ArtifactLinks.Provider value={openLink}>
           <ReportsList.Provider value={reportsList}>
            <Typing.Provider value={onTyping}>
            <Animated.FlatList
              ref={list}
              inverted
              {...(glideEnabled ? { itemLayoutAnimation: rowsGlide } : {})}
              style={moving ? styles.hidden : undefined}
              onLayout={(e) => setHeight(e.nativeEvent.layout.height)}
              onContentSizeChange={onContentSize}
              maintainVisibleContentPosition={hold}
              onViewableItemsChanged={onViewable}
              viewabilityConfig={viewability}
              // Upside down, iOS's own status-bar tap would go to the newest end: StatusBarTap takes it instead.
              scrollsToTop={false}
              renderScrollComponent={renderScroll}
              data={loading && items.length === 0 ? EMPTY_ROWS : newestFirst}
              // Opened again where it was left: there from its first frame, with every row down to the newest drawn.
              {...(reopened === undefined ? {} : { contentOffset: { x: 0, y: reopened.offset }, initialNumToRender: Math.max(INITIAL_ROWS, reopened.rows + 2) })}
              // Opened with unread messages: down to their bar drawn, and there from its first frame.
              {...(reopened !== undefined ? {} : { initialNumToRender: firstRows, ...(landAt === null ? {} : { contentOffset: { x: 0, y: landAt } }) })}
              windowSize={5}
              maxToRenderPerBatch={6}
              updateCellsBatchingPeriod={40}
              removeClippedSubviews={Platform.OS !== "ios"}
              keyExtractor={rowId}
              contentContainerStyle={[styles.list, { minWidth: threadLeast(paneWidth) }]}
              contentInsetAdjustmentBehavior="never"
              automaticallyAdjustKeyboardInsets={false}
              // A chat mounted while the drawer slides away can keep iOS's inset for the offscreen part.
              // The list already clears the Duo strip, and we inset the indicator for both bars below.
              automaticallyAdjustsScrollIndicatorInsets={false}
              keyboardDismissMode="interactive"
              keyboardShouldPersistTaps="handled"
              scrollIndicatorInsets={{ top: composerHeight, bottom: top }}
              onScroll={onScroll}
              onScrollBeginDrag={() => {
                following.current = false;
                relayShift.current = null;
              }}
              scrollEventThrottle={64}
              onScrollToIndexFailed={(info) => {
                list.current?.scrollToOffset({ offset: info.averageItemLength * info.index, animated: false });
                const a = aim.current;
                if (a === null) return;
                a.tries += 1;
                // Each try draws more of the thread, a few rows at a time (far fewer of them fit a screen at large text
                // sizes): it gives up only once one draws no more.
                const more = info.highestMeasuredFrameIndex > a.reached;
                a.reached = Math.max(a.reached, info.highestMeasuredFrameIndex);
                if (a.tries > 3 && !more) return void a.done?.();
                setTimeout(() => aimAt(info.index, a), 80);
              }}
              onEndReached={() => void (win === undefined ? session.loadOlder(chatKey) : session.pageWindow(chatKey, "older"))}
              // A window far back reads on towards the newest as it is scrolled down.
              {...(win === undefined ? {} : { onStartReached: () => void session.pageWindow(chatKey, "newer"), onStartReachedThreshold: 1 })}
              ListHeaderComponent={listHeader}
              {...(loading ? {} : { ListEmptyComponent: <EmptyThread picture={project} title={title} starters={starters} onPick={sayStarter} stopped={emptyStopped} /> })}
              // The list is upside down: its footer is the top, under the clear header.
              ListFooterComponent={listFooter}
              renderItem={renderRow}
            />
            </Typing.Provider>
           </ReportsList.Provider>
          </ArtifactLinks.Provider>
        </RevealArea>
        {Platform.OS === "ios" ? (
          <EdgeEffect
            side="top"
            tail={EDGE_TAIL}
            bleedLeft={stripLeft}
            bleedRight={stripRight}
            style={[styles.topEdge, { height: top }]}
            fallback={<LinearGradient pointerEvents="none" colors={topFade.colors} locations={topFade.locations} style={[styles.topFade, { height: topFade.height }]} />}
          >
            {inStrip ? null : (
              <ChatBar top={barTop} onBack={goBack} listButton={showListButton ? <ListBarButton chatKey={chatKey} onPress={drawer.open} /> : undefined} onInfo={openInfo}>
                <ChatTitle chatKey={chatKey} picture={project} bot={bot} title={title} status={status} busy={busy} onStop={titleStop} onPress={openInfo} />
              </ChatBar>
            )}
          </EdgeEffect>
        ) : null}
        {capsule === undefined ? null : (
          <View pointerEvents="box-none" style={[styles.capsuleRow, { top: barEnd + space.xs }]}>
            <PinCapsuleView capsule={capsule} onPress={() => (capsule.goesTo === undefined ? setPinsOpen(true) : actions.jumpTo(capsule.goesTo))} />
          </View>
        )}
        {/* The composer and what sits on it ride on the keyboard. */}
        <KeyboardDock lift={lift} style={styles.dock} pointerEvents="box-none">
          {chat.error === undefined ? null : <Text style={[type.footnote, styles.error, { color: t.danger, bottom: composerHeight + space.xs }]}>{chat.error.message}</Text>}
          {atNewest ? null : (
            // Its glass materializes rather than fading in: glass under an opacity below 1 doesn't draw (UIKit).
            <View style={[styles.down, { bottom: composerHeight + space.md }]}>
              <Glass interactive appear style={styles.downButton}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`${sentUp ? "Sent. " : ""}Scroll to the newest${cameSince > 0 ? `, ${String(cameSince)} new` : ""}`}
                  style={[styles.downHit, sentUp && styles.downSent]}
                  onPress={() => {
                    haptics.tap();
                    backToNewest();
                  }}
                >
                  {sentUp ? (
                    <Text style={[type.subhead, styles.downSentText, { color: t.label }]} maxFontSizeMultiplier={1.3}>
                      Sent
                    </Text>
                  ) : null}
                  <Icon name="down" size={18} color={t.label} weight="semibold" />
                </Pressable>
              </Glass>
              {cameSince > 0 ? (
                <View style={[styles.downCount, { backgroundColor: t.accentFill }]}>
                  <Text style={[type.caption, styles.downCountText, { color: t.onAccent }]} maxFontSizeMultiplier={1.3}>
                    {cameSince > 99 ? "99+" : String(cameSince)}
                  </Text>
                </View>
              ) : null}
            </View>
          )}
          {/* What the lead is doing, on one line over the composer's left edge, in the room the thread keeps for it. */}
          <View pointerEvents="none" style={[styles.turnBand, { bottom: composerHeight - space.sm + TURN_GAP }]}>
            <TurnLine chatKey={chatKey} writing={items.at(-1)?.state === "streaming"} still={!focused} />
          </View>
          <EdgeEffect
            side="bottom"
            tail={BOTTOM_EDGE_TAIL}
            bleedLeft={stripLeft}
            bleedRight={stripRight}
            fallback={<LinearGradient pointerEvents="none" colors={bottomFade.colors} locations={bottomFade.locations} style={[styles.bottomFade, { height: bottomFade.height }]} />}
          >
            {project === undefined && byOther ? (
              <PutAway words={deletedWords(deletedBy, me)} bottomInset={insets.bottom} onHeight={setComposerHeight} />
            ) : project !== undefined && isArchived(project) ? (
              <PutAway words={archivedWords(project, me)} project={project} bottomInset={insets.bottom} onHeight={setComposerHeight} />
            ) : (
              <Composer
                chatKey={chatKey}
                placeholder={messagePlaceholder(project?.title)}
                onSend={onComposerSend}
                upload={onComposerUpload}
                ended={ended}
                bottomInset={insets.bottom}
                onStop={own && stoppable ? stop : undefined}
                onHeight={setComposerHeight}
                mentionables={mentionables}
              />
            )}
          </EdgeEffect>
        </KeyboardDock>
      </View>
      {Platform.OS === "ios" && inStrip && showListButton ? <StripListSync chatKey={chatKey} navigation={navigation} onPress={drawer.open} onInfo={openInfo} /> : null}
      {Platform.OS === "android" && showListButton ? <AndroidListSync chatKey={chatKey} navigation={navigation} onPress={drawer.open} /> : null}
      {focused ? <StatusBarTap onTap={olderByAScreen} /> : null}
      <SelectText text={selecting} onClose={() => setSelecting(null)} />
      <PinnedSheet
        pins={pins ?? NO_PINS}
        open={pinsOpen}
        me={me}
        title={title}
        canUnpin={actions.pin !== undefined}
        onClose={() => setPinsOpen(false)}
        onGo={(messageId) => {
          setPinsOpen(false);
          // Once the sheet has gone down.
          setTimeout(() => actions.jumpTo(messageId), SHEET_GONE_MS);
        }}
        onUnpin={(messageId) => actions.pin?.(messageId, false)}
      />
      <ImageViewer image={image} onClose={() => setImage(null)} />
    </View>
  );
}

/** The turn line's gap over the composer's glass (the composer's own top inset is space.sm). */
const TURN_GAP = 6;
/** The room the thread keeps over the composer for the turn line, whether it shows or not: the newest message ends 10 pt over it. */
const TURN_BAND = TURN_LINE_HEIGHT + space.sm;

const NO_PINS: readonly ChatMessagePin[] = [];
const NO_MENTIONABLES: readonly MentionOption[] = [];
const NO_BOT_MENTIONS: ReadonlyArray<Extract<ChatMention, { kind: "bot" }>> = [];
const EMPTY_ROWS: readonly ThreadRow[] = [];
const rowId = (r: ThreadRow): string => r.id;
/** How long a sheet takes to go down, before the thread under it moves. */
const SHEET_GONE_MS = 350;

const stopId = (): string => `stop-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;

/** A chat with nothing in it yet: who it is, and a few things to say to start — or why it stopped. Turned upright:
 * the list is upside down, and on Android left for right too. */
function EmptyThread({ picture, title, starters, onPick, stopped }: { picture: Pictured | undefined; title: string; starters: readonly string[]; onPick: (text: string) => void; stopped?: TransientStatus | undefined }) {
  const t = useTheme();
  const canEnd = useEndsStop(stopped?.stop);
  if (stopped !== undefined) {
    const color = stopped.tone === "danger" ? t.danger : stopped.tone === "warning" ? t.warning : t.secondary;
    return (
      <View style={styles.emptyThread}>
        <Avatar name={title} size={88} picture={picture} bot={stopped.tone === "danger" ? "error" : "idle"} />
        <Text style={[type.title3, styles.center, { color: t.label }]}>Stopped</Text>
        <Text style={[type.subhead, styles.center, { color }]}>{stopped.label}</Text>
        {canEnd && stopped.stop ? <View style={styles.emptyAct}><OpenModels stop={stopped.stop} /></View> : null}
      </View>
    );
  }
  return (
    <View style={styles.emptyThread}>
      <Avatar name={title} size={88} picture={picture} />
      {starters.length === 0 ? null : (
        <>
          <Text style={[type.title3, styles.center, { color: t.label }]}>What would you like to do?</Text>
          <Starters starters={starters} onPick={onPick} />
        </>
      )}
    </View>
  );
}

function Starters({ starters, onPick, style }: { starters: readonly string[]; onPick: (text: string) => void; style?: ViewStyle }) {
  const t = useTheme();
  return (
    <View style={[styles.starters, style]}>
      {starters.map((s) => (
        <Pressable
          key={s}
          accessibilityRole="button"
          onPress={() => {
            haptics.tap();
            onPick(s);
          }}
          style={({ pressed }) => [styles.starter, { backgroundColor: t.fillQuiet }, pressed && styles.pressed]}
        >
          <Text style={[type.subhead, { color: t.label }]}>{s}</Text>
        </Pressable>
      ))}
    </View>
  );
}

/**
 * iOS's bar over the thread (chatOptions): glass list (or back) and Info buttons either side of the title, as the
 * stack's own. No left button beside the list on wide windows (src/split.ts): its room stays, the title centred.
 * Not in the Duo's side-strip poses, where iOS's own bar holds them (stripBar + StripListSync).
 */
function ChatBar({ top, onBack, listButton, onInfo, children }: { top: number; onBack: (() => void) | undefined; listButton?: ReactNode; onInfo: () => void; children: ReactNode }) {
  return (
    <View style={[styles.bar, { top }]} pointerEvents="box-none">
      {listButton !== undefined ? listButton : onBack === undefined ? <View style={styles.barButton} /> : <BarButton label="Back" symbol="chevron.left" onPress={onBack} />}
      {children}
      <BarButton label="Info" symbol="info.circle" onPress={onInfo} />
    </View>
  );
}

/** Narrow subscriber for the chat bar's unread/waiting dot so other bots' activity never re-renders the chat thread. */
const useOtherBotDot = (chatKey: Key): OtherBotDot => {
  const prefs = usePrefs();
  return useHubSelect((state) => otherBotDot(state, prefs, chatKey));
};

/** Glass button on normal iPhones that opens the swipe-aside bot list, with its unread/waiting dot on the lines as on the Duo. */
function ListBarButton({ chatKey, onPress }: { chatKey: Key; onPress: () => void }) {
  const t = useTheme();
  const dot = useOtherBotDot(chatKey);
  const dotColor = dot === "warning" ? t.warning : dot === "accent" ? t.accentFill : undefined;
  return (
    <Glass interactive style={styles.barButton}>
      <Pressable accessibilityRole="button" accessibilityLabel={listButtonLabel(dot)} style={styles.barHit} onPress={onPress}>
        <ListMenuIcon ink={t.label} dotColor={dotColor} />
      </Pressable>
    </Glass>
  );
}

/**
 * Keeps the folded iPhone Duo's right-hand control strip populated with the Chats list button (above Info), using a
 * crisp SF Symbol when quiet and a synchronously decoded data: PNG when another bot's unread/waiting dot shows.
 * Clears both right-rail items while the swipe-aside drawer is open so theme or badge updates never re-attach them
 * over the exposed chat strip.
 */
function StripListSync({
  chatKey,
  navigation,
  onPress,
  onInfo,
}: {
  chatKey: Key;
  navigation: NativeStackScreenProps<RootParams, "Chat">["navigation"];
  onPress: () => void;
  onInfo: () => void;
}) {
  const t = useTheme();
  const drawerActive = useDrawerActive();
  const dot = useOtherBotDot(chatKey);
  const dotColor = dot === "warning" ? t.warning : dot === "accent" ? t.accentFill : undefined;
  const imgKey = dotColor === undefined ? undefined : `${t.label}|${dotColor}`;
  const [drawn, setDrawn] = useState<{ readonly key: string; readonly uri: string } | undefined>(undefined);
  const uri = imgKey !== undefined && drawn?.key === imgKey ? drawn.uri : undefined;
  const onImage = useCallback(
    (next: string) => {
      if (imgKey !== undefined) setDrawn({ key: imgKey, uri: next });
    },
    [imgKey],
  );

  useLayoutEffect(() => {
    if (drawerActive) {
      navigation.setOptions({
        headerBackVisible: false,
        unstable_headerLeftItems: () => [],
        unstable_headerRightItems: () => [],
      });
      return;
    }
    const label = listButtonLabel(dot);
    navigation.setOptions({
      headerBackVisible: false,
      unstable_headerLeftItems: () => [
        {
          type: "button",
          label: "Chats",
          icon: uri !== undefined ? { type: "image", source: { uri, scale: PixelRatio.get() }, tinted: false } : { type: "sfSymbol", name: "line.3.horizontal" },
          accessibilityLabel: label,
          onPress,
        },
      ],
      unstable_headerRightItems: () => [
        {
          type: "button",
          label: "Info",
          icon: { type: "sfSymbol", name: "info.circle" },
          accessibilityLabel: "Info",
          onPress: onInfo,
        },
      ],
    });
  }, [navigation, drawerActive, dot, uri, onPress, onInfo]);

  if (dotColor === undefined || uri !== undefined) return null;
  return <ListBarImage ink={t.label} dotColor={dotColor} onImage={onImage} />;
}

/** Android header button to open the swipe-aside bot list, with its unread/waiting dot on the lines. */
function AndroidListSync({ chatKey, navigation, onPress }: { chatKey: Key; navigation: NativeStackScreenProps<RootParams, "Chat">["navigation"]; onPress: () => void }) {
  const t = useTheme();
  const dot = useOtherBotDot(chatKey);
  const dotColor = dot === "warning" ? t.warning : dot === "accent" ? t.accentFill : undefined;
  useEffect(() => {
    navigation.setOptions({
      headerBackVisible: false,
      headerLeft: () => (
        <Pressable accessibilityRole="button" accessibilityLabel={listButtonLabel(dot)} hitSlop={8} onPress={onPress} style={styles.androidListBtn}>
          <ListMenuIcon ink={t.label} dotColor={dotColor} size={26} />
        </Pressable>
      ),
    });
    return () => {
      navigation.setOptions({ headerLeft: () => null });
    };
  }, [navigation, dot, dotColor, onPress, t.label]);
  return null;
}

/**
 * The chat's bar in the Duo's side-strip poses: iOS's own, see-through over the thread, the title capsule in it, its
 * Back and an Info button (`onInfo`; none beside the list), which iOS stands in the strip under the status. When
 * `managedByStripSync` is true (folded Duo drawer), `StripListSync` owns both left and right rail items so theme
 * updates never re-attach them over an open drawer; otherwise we explicitly clear `unstable_headerLeftItems` so
 * unfolding to wide mode removes the folded list button.
 */
export const stripBar = (
  t: Palette,
  headerTitle: () => ReactNode,
  onInfo: (() => void) | undefined,
  managedByStripSync = false,
): NativeStackNavigationOptions => ({
  headerShown: true,
  headerTransparent: true,
  headerShadowVisible: false,
  headerTintColor: t.label,
  headerBackButtonDisplayMode: "minimal",
  headerTitle,
  ...(managedByStripSync
    ? {}
    : {
        unstable_headerLeftItems: () => [],
        unstable_headerRightItems: () =>
          onInfo === undefined ? [] : [{ type: "button", label: "Info", icon: { type: "sfSymbol", name: "info.circle" }, accessibilityLabel: "Info", onPress: onInfo }],
      }),
});

/** One of the bar's glass buttons. */
function BarButton({ label, symbol, onPress }: { label: string; symbol: "chevron.left" | "info.circle"; onPress: () => void }) {
  const t = useTheme();
  return (
    <Glass interactive style={styles.barButton}>
      <Pressable accessibilityRole="button" accessibilityLabel={label} style={styles.barHit} onPress={onPress}>
        <Symbol ios={symbol} android={symbol === "info.circle" ? "info" : "arrow_back"} size={symbol === "info.circle" ? 26 : 24} color={t.label} />
      </Pressable>
    </Glass>
  );
}

/**
 * The chat's name and how it is, in a glass capsule over the thread, as iOS 26's chat apps draw it. Tapped, its Info, as
 * Messages'. `strip`: in the Duo's side-strip poses, where iOS's bar centres its title STRIP_TITLE_DRIFT toward the strip from the
 * thread's middle, the capsule keeps twice that clear on the strip's side, so it centres over the thread under it.
 * `more`: where no Info button stands beside it, a chevron after the name says it opens Info, as Messages' capsule's.
 */
/** The chat's title: a tap opens its info; while its lead works, a hold (or VoiceOver's actions) stops it (`onStop`). */
function ChatTitle({
  chatKey,
  picture,
  bot,
  title,
  status,
  busy,
  onPress,
  onStop,
  strip,
  more,
}: {
  chatKey: Key;
  picture: Pictured | undefined;
  bot: BotState | undefined;
  title: string;
  status: string | undefined;
  busy: boolean;
  onPress: () => void;
  onStop?: (() => void) | undefined;
  strip?: Strip | undefined;
  more?: boolean;
}) {
  const t = useTheme();
  const items = useMemo((): readonly MenuItem[] => (onStop === undefined ? [] : [{ label: `Stop ${title}`, icon: "stop", destructive: true, onPress: onStop }]), [onStop, title]);
  const capsule = (
    // The glass gives the press its own response: no dimming, which glass doesn't draw under. With nothing to stop, a
    // hold opens no menu.
    <HoldMenu items={items} radius={shape.float} onPress={onPress} accessibilityRole="button" accessibilityLabel={status === undefined ? title : `${title}, ${status}`} accessibilityHint="Shows the chat's info" style={styles.titleShrink}>
      <Glass interactive style={styles.titleGlass}>
        <View style={styles.title}>
          <Avatar name={title} size={30} picture={picture} bot={bot} />
          <View style={styles.titleText}>
            <View style={styles.titleName}>
              <Text style={[type.headline, styles.titleNameText, { color: t.label }]} numberOfLines={1} maxFontSizeMultiplier={1.3}>
                {title}
              </Text>
              {more === true ? <Icon name="chevron" size={11} color={t.tertiary} weight="semibold" /> : null}
            </View>
            {status === undefined ? null : (
              <Text style={[type.caption2, { color: busy ? t.accent : t.secondary }]} numberOfLines={1} maxFontSizeMultiplier={1.3}>
                {status}
              </Text>
            )}
          </View>
        </View>
      </Glass>
    </HoldMenu>
  );
  // Its live screens' mark beside it, as tall: the title gives it room, so the two fit where the capsule did.
  const face = (
    <View style={styles.titleRow}>
      {capsule}
      <ScreensLive chatKey={chatKey} />
    </View>
  );
  if (strip === undefined) return face;
  const room = 2 * STRIP_TITLE_DRIFT;
  return <View style={{ paddingLeft: strip.left > 0 ? room : 0, paddingRight: strip.right > 0 ? room : 0 }}>{face}</View>;
}

interface RowProps {
  readonly row: ThreadRow;
  readonly chatKey: Key;
  readonly title: string;
  readonly project: Pictured | undefined;
  readonly simple: boolean;
  readonly me: string | undefined;
  readonly canAnswer: ReadonlySet<number> | undefined;
  /** The parts that ask in the lead's own words and still wait: their menu dismisses them. */
  readonly asks: ReadonlySet<number> | undefined;
  readonly actions: ThreadActions;
  readonly lit: boolean;
  /** Pinned for the chat: its menu says Unpin. */
  readonly pinned: boolean;
  readonly enter: { at: number; step: number } | undefined;
  readonly reduce: boolean;
  /** The reply streaming in, or the message the chat lands on: its height. */
  readonly onLayout: ((e: LayoutChangeEvent) => void) | undefined;
  /** The unread bar's: the thread is opened at it. */
  readonly mark: ((v: HostInstance | null) => void) | undefined;
}

/** Draws again only when its own row changed: the thread's rows are made anew with each streamed word. */
const sameProps = (a: RowProps, b: RowProps): boolean =>
  a.chatKey === b.chatKey && a.title === b.title && a.project === b.project && a.simple === b.simple && a.me === b.me && a.canAnswer === b.canAnswer && a.asks === b.asks && a.actions === b.actions && a.lit === b.lit && a.pinned === b.pinned && a.enter === b.enter && a.reduce === b.reduce && a.onLayout === b.onLayout && a.mark === b.mark && sameRow(a.row, b.row);

/** Fixed-height folded-run toggle row wrapped in a host view so placeOf can track its distance from the newest end. */
function RelayRunRow({
  run,
  open,
  afterRelay,
  onToggle,
  onMark,
}: {
  run: RelayRun;
  open: boolean;
  afterRelay: boolean;
  onToggle: ThreadActions["toggleRelayRun"];
  onMark: ThreadActions["markRelayRun"];
}) {
  const ref = useCallback((node: HostInstance | null) => onMark(run.key, node), [onMark, run.key]);
  return (
    <View ref={ref} collapsable={false}>
      <RelayRunLine run={run} open={open} afterRelay={afterRelay} onToggle={onToggle} />
    </View>
  );
}

/** Time header row: the only row that subscribes to the minute clock ("Today" -> "Yesterday"). */
function TimeRow({ at }: { at: string }) {
  const t = useTheme();
  const now = useNow();
  return (
    <View style={styles.timeRow} accessibilityRole="header">
      {/* Just the time, centred and quiet: no capsule or rule around it. */}
      <Text style={[type.caption, { color: t.quiet }]} maxFontSizeMultiplier={1.4}>
        {timeLine(at, now)}
      </Text>
    </View>
  );
}

const RowView = memo(function RowView({ row, chatKey, title, project, simple, me, canAnswer, asks, actions, lit, pinned, enter, reduce, onLayout, mark }: RowProps) {
  const t = useTheme();
  // Entering only as it mounts soon after it came: a row scrolled back to later shows still.
  const [motion] = useState(() => (enter !== undefined && Date.now() - enter.at < ENTER_MS ? enter : undefined));
  if (row.t === "time") return <TimeRow at={row.at} />;
  if (row.t === "unread") {
    return (
      <View ref={mark} style={[styles.unreadBar, { backgroundColor: t.fillQuiet }]} accessibilityRole="header">
        <Text style={[type.footnote, styles.strong, { color: t.secondary }]}>Unread Messages</Text>
      </View>
    );
  }
  if (row.t === "screen") return <ScreenRow chatKey={chatKey} sessionId={row.sessionId} />;
  if (row.t === "relayRun") {
    return <RelayRunRow run={row.run} open={row.open} afterRelay={row.afterRelay === true} onToggle={actions.toggleRelayRun} onMark={actions.markRelayRun} />;
  }
  const litStyle = lit ? [styles.litRow, { backgroundColor: t.accentSoft }] : undefined;
  if (row.side === "them" && isBotRelay(row.item)) {
    const messageId = row.item.message?.messageId;
    const more = messageId === undefined ? undefined : moreActions(actions, messageId, pinned);
    const files = attachmentBubbles(row.item);
    const when = fullTime(row.item.at);
    const who = agentName(row.item.message);
    const said = { who, at: bubbleTime(row.item.at) };
    const media = files.length === 0 ? null : <SentFiles files={files} chatKey={chatKey} mine={false} actions={actions} when={when} said={said} target={undefined} more={more} />;
    const relay = (
      <BotRelayRow
        item={row.item}
        afterRelay={row.afterRelay === true}
        relays={row.relays}
        lit={lit}
        more={more}
        onSelectText={actions.selectText}
        onOpenArtifact={(name, version) => actions.openArtifact(name, version)}
        media={media}
      />
    );
    if (motion === undefined) {
      return (
        <View onLayout={onLayout} style={litStyle}>
          {relay}
        </View>
      );
    }
    return (
      <Animated.View entering={bubbleIn(false, motion.step, reduce)} onLayout={onLayout} style={litStyle}>
        {relay}
      </Animated.View>
    );
  }
  const headed = row.head === true;
  const item = <ItemView item={row.item} side={row.side} first={row.first} headed={headed} chatKey={chatKey} title={title} simple={simple} me={me} canAnswer={canAnswer} asks={asks} actions={actions} pinned={pinned} />;
  const body =
    row.side === "center" ? (
      item
    ) : (
      <Revealed mine={row.side === "me"} time={bubbleTime(row.item.at)} worked={row.worked}>
        {item}
      </Revealed>
    );
  // Who wrote the bubbles under it, on a line of its own over them that a swipe for the times leaves where it is: the
  // lead, a teammate, an agent or a visiting bot's direct reply, each bubble flush at the thread's one left edge.
  const content = (
    <>
      {headed ? <SenderHeader item={row.item} chatKey={chatKey} title={title} project={project} onOpen={actions.openBot} /> : null}
      {body}
    </>
  );
  if (motion === undefined) {
    if (onLayout === undefined && litStyle === undefined && !headed) return body;
    return (
      <View onLayout={onLayout} style={litStyle}>
        {content}
      </View>
    );
  }
  return (
    <Animated.View entering={bubbleIn(row.side === "me", motion.step, reduce)} onLayout={onLayout} style={litStyle}>
      {content}
    </Animated.View>
  );
}, sameProps);

/**
 * A row's place in the thread as it's laid out, read at once (React Native's DOM): how far its cell starts from the
 * newest end, its height, the thread's and the height of what is drawn of it. Undefined outside a scroll view.
 */
function placeOf(row: HostInstance): { y: number; length: number; visible: number; content: number } | undefined {
  // The row, its cell and any views between, up to the scroll view's content.
  let el = row;
  let y = 0;
  for (let depth = 0; depth < 8; depth++) {
    // Host views' parents are host views.
    const parent = el.offsetParent as HostInstance | null;
    if (parent === null) return undefined;
    if (/ScrollView/.test(parent.tagName)) {
      const visible = parent.offsetHeight;
      return visible > 0 ? { y, length: row.offsetHeight, visible, content: el.offsetHeight } : undefined;
    }
    y += el.offsetTop;
    el = parent;
  }
  return undefined;
}

/** A bot this one proposes: its card, which stays the same card however it went. */
function InlineBot({ chatKey, item, made, onOpen }: { chatKey: Key; item: CommandApprovalItem; made: Proposal; onOpen: ThreadActions["openBot"] }) {
  const session = useSession();
  const navigation = useNavigation<NavigationProp<RootParams>>();
  const now = useHubSelect((s) => botCard(item, made, s), shallowEqual);
  const other = useHubSelect((s) => waitsOnOther(s, item.requestId));
  if (now === undefined) return null;
  const { stage, answering, settled, forbidden, percent, key, by } = now;
  return (
    <View style={[styles.card, styles.groupGap]}>
      <BotCard
        made={made}
        stage={stage}
        answering={answering}
        settled={settled}
        forbidden={forbidden}
        percent={percent}
        by={by}
        other={other}
        onAnswer={async (d) => {
          const ok = await session.answer(item.requestId, d);
          // Answered after all, as its card already shows: nothing to say.
          const waits = botCard(botItemNow(session.state, chatKey, item), made, session.state).stage === "waiting";
          return { ok, problem: waits ? answerProblem(session.state.answerErrors[item.requestId]) : undefined };
        }}
        onDetails={() => navigation.navigate("BotDetails", { key: chatKey, item })}
        onOpen={key === undefined ? undefined : () => onOpen(key)}
      />
    </View>
  );
}

/** An approval asked in the chat: its card while it's open, then a line saying how it went; a proposed bot's is its own. */
function InlineApproval({ chatKey, item, onOpen }: { chatKey: Key; item: CommandApprovalItem; onOpen: ThreadActions["openBot"] }) {
  const preview = item.permission?.preview;
  const made = useMemo(() => (preview === undefined ? undefined : proposal(preview)), [preview]);
  return made === undefined ? <InlineAsk chatKey={chatKey} item={item} /> : <InlineBot chatKey={chatKey} item={item} made={made} onOpen={onOpen} />;
}

function InlineAsk({ chatKey, item }: { chatKey: Key; item: CommandApprovalItem }) {
  const session = useSession();
  const slice = useHubSelect(
    (s) => ({
      open: item.state === "open" ? s.requests?.find((r) => r.requestId === item.requestId) : undefined,
      decided: s.decided[item.requestId],
      project: s.projects?.[chatKey],
      answering: s.answering[item.requestId] === true,
      error: s.answerErrors[item.requestId],
    }),
    shallowEqual,
  );
  const open = slice?.open;
  // Answered with its card on screen in this row, the card stays as it was and says how it went in its answers' place.
  const seen = useRef<HumanRequest>(undefined);
  useEffect(() => {
    if (open !== undefined) seen.current = open;
  }, [open]);
  const request = open ?? seen.current;
  if (request === undefined) return <ApprovalOutcomeLine item={item} decided={slice?.decided} />;
  const project = slice?.project;
  return (
    <View style={[styles.card, styles.groupGap]}>
      <ApprovalCard
        key={request.requestId}
        request={request}
        projectTitle={project?.title}
        picture={project}
        answering={slice?.answering === true}
        error={slice?.error}
        outcome={open === undefined ? approvalOutcome(item, slice?.decided).text : undefined}
        onAnswer={(d) => session.answer(request.requestId, d, request.taskGated?.confirmationId)}
      />
    </View>
  );
}

/** What the chat asks the person to type: a secret, one field of a site's, or a sign-in. */
function InlineSecret({ chatKey, item, at, title }: { chatKey: Key; item: SecretRequestItem; at: string; title: string }) {
  const project = useHubSelect((s) => s.projects?.[chatKey]);
  const Ask = item.secureInput?.signIn === undefined ? SecretCard : SignInCard;
  return (
    <View style={[styles.card, styles.groupGap]}>
      <Ask item={item} who={project?.title ?? title} picture={project} at={bubbleTime(at)} />
    </View>
  );
}

/** A proposal to bring items from 1Password: answered with its card on screen, the card stays. */
function InlineImport({ chatKey, card, at, title }: { chatKey: Key; card: VaultImportCard; at: string; title: string }) {
  const project = useHubSelect((s) => s.projects?.[chatKey]);
  const [shown] = useState(card.state === "open");
  if (!shown) return <ImportOutcomeLine card={card} />;
  return (
    <View style={[styles.card, styles.groupGap]}>
      <ImportCard card={card} who={project?.title ?? title} picture={project} at={bubbleTime(at)} />
    </View>
  );
}

/** O(1) live streaming bubble: subscribes directly to Session's rAF-coalesced stream channel so incoming tokens never re-render Chat or FlatList. */
function StreamingBubble({
  chatKey,
  messageId,
  initialText,
  holdsBlocks,
  mentioned,
  mentions,
  onMentionPress,
}: {
  chatKey: Key;
  messageId: string;
  initialText: string;
  holdsBlocks: boolean;
  mentioned: boolean;
  mentions: readonly BubbleMention[] | undefined;
  onMentionPress: (mention: BubbleMention) => void;
}) {
  const t = useTheme();
  const session = useSession();
  const subscribe = useCallback((listener: () => void) => session.subscribeStream(chatKey, messageId, listener), [session, chatKey, messageId]);
  const raw = useSyncExternalStore(subscribe, () => session.streamText(chatKey, messageId) ?? initialText);
  const text = unmarked(raw);
  if (text.trim() === "") return null;
  return (
    <Bubble side="them" mentioned={mentioned}>
      <Markdown text={text} ink={t.label} fit={false} streaming holdsBlocks={holdsBlocks} mentions={mentions} onMentionPress={onMentionPress} />
    </Bubble>
  );
}

function ItemView({
  item,
  side,
  first,
  headed,
  chatKey,
  title,
  simple,
  me,
  canAnswer,
  asks,
  actions,
  pinned,
}: {
  item: ChatItem;
  side: "me" | "them" | "center";
  first: boolean;
  /** Under its sender's header, which has the group's room above it. */
  headed: boolean;
  chatKey: Key;
  title: string;
  simple: boolean;
  me: string | undefined;
  canAnswer: ReadonlySet<number> | undefined;
  asks: ReadonlySet<number> | undefined;
  actions: ThreadActions;
  pinned: boolean;
}) {
  const t = useTheme();
  const session = useSession();
  const continuation = headed ? undefined : directReplyOf(item);
  const gap = first && !headed && continuation === undefined ? styles.groupGap : styles.tightGap;
  const inline = item.message?.item;
  if (inline?.kind === "command_approval") return <InlineApproval chatKey={chatKey} item={inline} onOpen={actions.openBot} />;
  if (inline?.kind === "secret_request") return <InlineSecret chatKey={chatKey} item={inline} at={item.at} title={title} />;
  const saved = (item.message as { skillSaved?: SkillSaved } | undefined)?.skillSaved;
  if (saved !== undefined) return <SkillLine saved={saved} onPress={() => actions.openSkill(saved.name)} />;
  const changed = setupLine(item.message);
  if (changed !== undefined && item.message !== undefined) return <SetupChangedLine chatKey={chatKey} messageId={item.message.messageId} line={changed} onOpen={actions.openInfo} />;
  if (heldLine(item.message)) return <HeldLine text={item.text} onPress={actions.openMemory} />;
  const vaultImport = (item.message as { vaultImport?: VaultImportCard } | undefined)?.vaultImport;
  if (vaultImport !== undefined) return <InlineImport key={vaultImport.proposalId} chatKey={chatKey} card={vaultImport} at={item.at} title={title} />;
  const published = item.message?.artifact;
  if (published !== undefined) return <ArtifactCard published={published} when={bubbleTime(item.at)} onPress={() => actions.openArtifact(published.name, published.version)} />;
  if (side === "center") return <Event text={item.text} />;

  const messageId = item.message?.messageId;
  const who = item.author === "human" ? (item.message?.person !== undefined && me !== undefined && item.message.person.personId !== me ? item.message.person.name : "You") : item.author === "agent" ? agentName(item.message) : title;
  const files = attachmentBubbles(item);
  const msgMentions = item.message?.mentions ?? (item.clientRequestId === undefined ? undefined : session.pendingMentions(item.clientRequestId));
  const bubbleMentions = bubbleMentionsOf(msgMentions, me);
  const mentioned = side === "them" && mentionsMe(msgMentions, me);
  const sentToBots = item.author === "human" ? mentionedBotsOf(msgMentions) : NO_BOT_MENTIONS;
  const mentionOrigin = item.author === "human" ? item.message?.mentionFrom : undefined;
  const onMentionPress = actions.openMention;

  if (side === "me") {
    const when = fullTime(item.at);
    const said = { who, at: bubbleTime(item.at) };
    const note = sendNote(item);
    const via = viaNote(item);
    const retry = item.state === "failed" || item.state === "unanswered";
    const replied = replyOf(item.text);
    const words = replied?.body ?? item.text;
    const quotedId = item.message?.replyTo?.messageId ?? item.replyTo?.messageId;
    const quotedWho = quotedId === undefined ? title : actions.whoWrote(quotedId);
    return (
      <View style={[styles.me, gap]}>
        {words.trim() === "" ? null : (
          <View style={styles.mineRow}>
            {/* Held still while it goes: no dimming that lifts when the hub has it. */}
            <View style={styles.mineBubble}>
              <HeldBubble
                actions={actions}
                mine
                when={when}
                said={said}
                text={words}
                target={messageId === undefined ? undefined : { id: messageId, part: 0, who }}
                more={messageId === undefined ? undefined : moreActions(actions, messageId, pinned)}
                onPress={
                  retry
                    ? () => {
                        haptics.tap();
                        session.resend(chatKey, item.id);
                      }
                    : undefined
                }
                bubble={
                  replied === undefined && jumbo(words) > 0 ? (
                    <Jumbo side="me" text={words} count={jumbo(words)} />
                  ) : (
                    <Bubble side="me">
                      {replied === undefined ? null : <Quote who={quotedWho} quote={replied.quote} onAccent onPress={quotedId === undefined ? undefined : () => actions.jumpTo(quotedId)} />}
                      <Markdown text={words} ink={t.onAccentDeep} onAccent fit holdsBlocks={false} chips={item.chips && chipRanges(words, item.chips, item.text.length - words.length)} mentions={bubbleMentions} onMentionPress={onMentionPress} />
                    </Bubble>
                  )
                }
              />
              {files.length === 0 ? <SendWait state={item.state} at={item.at} /> : null}
            </View>
            {retry ? <NotSent chatKey={chatKey} id={item.id} note={note} /> : null}
          </View>
        )}
        <SentFiles
          files={files}
          chatKey={chatKey}
          mine
          actions={actions}
          when={when}
          said={said}
          target={messageId === undefined ? undefined : { id: messageId, part: 0, who }}
          more={messageId === undefined ? undefined : moreActions(actions, messageId, pinned)}
          wait={<SendWait state={item.state} at={item.at} />}
        />
        {mentionOrigin !== undefined ? (
          <MentionOriginLine origin={mentionOrigin} align="right" onOpen={actions.openBot} />
        ) : sentToBots.length > 0 ? (
          <SentToBots bots={sentToBots} align="right" onOpen={actions.openBot} />
        ) : null}
        {note === undefined ? null : (
          <View style={styles.noteRow}>
            <Text style={[type.caption, styles.note, { color: retry ? t.danger : t.secondary }]}>{note}</Text>
            {/* Only files: the ! goes by the note, as there's no text bubble to put it by. */}
            {retry && words.trim() === "" ? <NotSent chatKey={chatKey} id={item.id} note={note} /> : null}
          </View>
        )}
        {via === undefined ? null : <Text style={[type.caption, styles.note, { color: t.secondary }]}>{via}</Text>}
      </View>
    );
  }

  const streaming = item.state === "streaming";
  if (streaming) {
    const streamView = (
      <StreamingBubble
        chatKey={chatKey}
        messageId={item.id}
        initialText={item.text}
        holdsBlocks={item.author !== "human"}
        mentioned={mentioned}
        mentions={bubbleMentions}
        onMentionPress={onMentionPress}
      />
    );
    if (files.length === 0) return <View style={[styles.them, gap]}>{streamView}</View>;
    const when = fullTime(item.at);
    const said = { who, at: bubbleTime(item.at) };
    return (
      <View style={[styles.them, gap]}>
        {streamView}
        <SentFiles files={files} chatKey={chatKey} mine={false} actions={actions} when={when} said={said} target={undefined} more={undefined} />
      </View>
    );
  }

  const when = fullTime(item.at);
  const said = { who, at: bubbleTime(item.at) };
  const parts = partBubbles(item);
  const more = messageId === undefined ? undefined : moreActions(actions, messageId, pinned);
  // The person's message a bubble answers, over its part's first bubble: only where the hub kept one.
  const answersAt = (i: number) => (i > 0 && parts[i - 1]?.part === parts[i]?.part ? undefined : answersOf(item.message, parts[i]?.part ?? 0));
  const folded = foldPictures(
    parts.map((p, i) => ({ ...p, i })),
    (p) => p.bubble,
    (p) => answersAt(p.i) !== undefined,
  );
  const shown = folded.map(({ item: { bubble: b, i, part }, strip }) => {
        const block = item.message?.parts?.[parts[i]?.part ?? 0]?.block;
        if (block && !showBlock(block.kind, simple)) return null;
        const answers = answersAt(i);
        if (strip !== undefined)
          return (
            <StripView key={i} pictures={strip} chatKey={chatKey} actions={actions} when={when} said={said} mine={false} target={messageId === undefined ? undefined : { id: messageId, part: i, who }} more={more} />
          );
        return (
          <BubbleView
            key={i}
            bubble={b}
            canAnswer={canAnswer?.has(part) ?? false}
            chatKey={chatKey}
            actions={actions}
            target={messageId === undefined ? undefined : { id: messageId, part, who }}
            more={messageId !== undefined && asks?.has(part) ? dismissAction(actions, messageId, part, more) : more}
            fit
            when={when}
            said={said}
            answers={answers}
            holdsBlocks={item.author !== "human"}
            mentioned={mentioned}
            chips={item.author === "human" && item.chips && b.kind === "text" && b.text === item.text ? chipRanges(item.text, item.chips) : undefined}
            mentions={bubbleMentions}
            onMentionPress={onMentionPress}
          />
        );
      });
  const media = <SentFiles files={files} chatKey={chatKey} mine={false} actions={actions} when={when} said={said} target={messageId === undefined ? undefined : { id: messageId, part: 0, who }} more={more} />;
  // The reports its words link, each as its card under its bubbles: publishing one posts nothing in the chat by itself.
  const linked = item.author === "human" || !item.text.includes("artifact:") ? null : <LinkedReports text={item.text} onOpen={(name, version) => actions.openArtifact(name, version)} />;
  return (
    <View style={[styles.them, gap, continuation !== undefined && styles.continuation]}>
      {shown}
      {continuation === undefined ? null : <DirectSource origin={continuation} onOpen={actions.openBot} />}
      {linked}
      {media}
      {mentionOrigin !== undefined ? (
        <MentionOriginLine origin={mentionOrigin} align="left" onOpen={actions.openBot} />
      ) : sentToBots.length > 0 ? (
        <SentToBots bots={sentToBots} align="left" onOpen={actions.openBot} />
      ) : null}
    </View>
  );
}

/**
 * The header over an incoming group, the desktop's own (screens/chat/FromLabel.tsx): the sender's avatar and name, left
 * at the bubbles' edge. The lead by its bot, a teammate by their picture, an agent by the key that wrote it; a visiting
 * bot's direct reply adds a quiet envelope, and its name opens the reply where it came from.
 */
function SenderHeader({ item, chatKey, title, project, onOpen }: { item: ChatItem; chatKey: Key; title: string; project: Pictured | undefined; onOpen: ThreadActions["openBot"] }) {
  const t = useTheme();
  const direct = directReplyOf(item);
  const person = item.author === "human" ? item.message?.person : undefined;
  // Only subscribe to the store for visiting bots (direct replies); the chat's own lead uses `project` passed from Chat.
  const directKey = direct === undefined ? undefined : keyOf(direct);
  const directBot = useHubSelect((s) => (directKey === undefined ? undefined : s.projects?.[directKey]));
  const bot = direct === undefined ? (item.author === "lead" ? project : undefined) : directBot;
  const name = direct?.title ?? (item.author === "lead" ? title : (person?.name ?? agentName(item.message)));
  const avatar =
    person !== undefined ? (
      <Avatar person name={name} size={HEADER_AVATAR} picture={{ personId: person.personId }} />
    ) : (
      <Avatar name={name} size={HEADER_AVATAR} picture={direct === undefined ? bot : (bot ?? direct)} />
    );
  const named = (
    <Text style={[type.footnote, styles.strong, styles.headerName, { color: t.label }]} numberOfLines={1} maxFontSizeMultiplier={1.4}>
      {name}
    </Text>
  );
  if (direct === undefined) {
    return (
      <View style={styles.header} accessible accessibilityRole="header" accessibilityLabel={name}>
        {avatar}
        {named}
      </View>
    );
  }
  return (
    <DirectSource origin={direct} onOpen={onOpen}>
      {avatar}
      {named}
    </DirectSource>
  );
}

function DirectSource({ origin, onOpen, children }: { origin: ChatMentionOrigin; onOpen: ThreadActions["openBot"]; children?: ReactNode }) {
  const t = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${origin.title}, Direct message`}
      accessibilityHint="Opens the original reply"
      hitSlop={8}
      onPress={() => onOpen(keyOf(origin), origin.messageId)}
      style={({ pressed }) => [children === undefined ? styles.source : styles.header, pressed && styles.pressed]}
    >
      {children}
      <Icon name="envelope" size={13} color={t.quiet} />
    </Pressable>
  );
}

/** The header's avatar, its name's line high so the two centre: the desktop's 20. */
const HEADER_AVATAR = 20;

/** Quiet line under a bubble that `@mentioned` another bot: "Sent to [bot] Shop", tappable to open that bot's chat. */
function SentToBots({ bots, align, onOpen }: { bots: ReadonlyArray<Extract<ChatMention, { kind: "bot" }>>; align: "left" | "right"; onOpen: (key: Key) => void }) {
  const t = useTheme();
  const projects = useHubSelect((s) => s.projects);
  return (
    <View style={[styles.mentionMeta, align === "right" ? styles.mentionMetaRight : styles.mentionMetaLeft]}>
      <Text style={[type.caption, { color: t.quiet }]} maxFontSizeMultiplier={1.3}>
        Sent to
      </Text>
      {bots.map((b, i) => {
        const target = keyOf(b);
        const proj = projects?.[target];
        return (
          <Pressable
            key={target}
            accessibilityRole="button"
            accessibilityLabel={`Open ${b.title}`}
            hitSlop={6}
            onPress={() => onOpen(target)}
            style={({ pressed }) => [styles.mentionMetaTarget, pressed && styles.pressed]}
          >
            {i > 0 ? (
              <Text style={[type.caption, { color: t.quiet }]} maxFontSizeMultiplier={1.3}>
                ,
              </Text>
            ) : null}
            <Avatar name={b.title} size={14} picture={proj ?? { machineId: b.machineId, projectId: b.projectId }} />
            <Text style={[type.caption, styles.senderName, { color: t.secondary }]} numberOfLines={1} maxFontSizeMultiplier={1.3}>
              {b.title}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

/** Quiet line under a cross-bot `@mention` copy in the mentioned bot's chat: "Mentioned in [bot] Origin". */
function MentionOriginLine({ origin, align, onOpen }: { origin: ChatMentionOrigin; align: "left" | "right"; onOpen: (key: Key, messageId?: string) => void }) {
  const t = useTheme();
  const target = keyOf(origin);
  const proj = useHubSelect((s) => s.projects?.[target]);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Mentioned in ${origin.title}`}
      hitSlop={6}
      onPress={() => onOpen(target, origin.messageId)}
      style={({ pressed }) => [styles.mentionMeta, align === "right" ? styles.mentionMetaRight : styles.mentionMetaLeft, pressed && styles.pressed]}
    >
      <Text style={[type.caption, { color: t.quiet }]} maxFontSizeMultiplier={1.3}>
        Mentioned in
      </Text>
      <Avatar name={origin.title} size={14} picture={proj ?? { machineId: origin.machineId, projectId: origin.projectId }} />
      <Text style={[type.caption, styles.senderName, { color: t.secondary }]} numberOfLines={1} maxFontSizeMultiplier={1.3}>
        {origin.title}
      </Text>
    </Pressable>
  );
}

/**
 * A send still on its way, once it's slow (sendWait): the desktop's waiting mark, an open ring of cells, beside the
 * bubble's foot, fading in on the desktop's curve. Out of the row's layout, so the bubble and the thread hold still as it
 * comes and goes; a send the hub takes within SLOW_SEND_MS never shows it.
 */
function SendWait({ state, at }: Pick<ChatItem, "state" | "at">) {
  const reduce = useReduceMotion();
  const [nowMs, setNow] = useState(Date.now);
  const wait = sendWait({ state, at }, nowMs);
  const inMs = wait?.inMs;
  useEffect(() => {
    if (inMs === undefined || inMs === 0) return;
    const timer = setTimeout(() => setNow(Date.now()), inMs);
    return () => clearTimeout(timer);
  }, [inMs]);
  if (wait === undefined || wait.inMs > 0) return null;
  const fade = reduce ? 0 : dur.quick;
  return (
    <Animated.View entering={FadeIn.duration(fade).easing(ease.snap)} exiting={FadeOut.duration(fade).easing(ease.snap)} style={styles.wait}>
      <StateGlyph state="queued" label={wait.words} />
    </Animated.View>
  );
}

/** A send that didn't go: its red !, which offers Try Again and Delete, as Messages' does. */
function NotSent({ chatKey, id, note }: { chatKey: Key; id: string; note: string | undefined }) {
  const t = useTheme();
  const session = useSession();
  const again = () => {
    haptics.tap();
    session.resend(chatKey, id);
  };
  const remove = () => session.discard(chatKey, id);
  const open = () => {
    haptics.tap();
    if (Platform.OS === "ios") {
      ActionSheetIOS.showActionSheetWithOptions({ message: note, options: ["Try Again", "Delete", "Cancel"], destructiveButtonIndex: 1, cancelButtonIndex: 2 }, (i) => {
        if (i === 0) again();
        if (i === 1) remove();
      });
    } else {
      Alert.alert("Not Sent", note, [
        { text: "Cancel", style: "cancel" },
        { text: "Delete", style: "destructive", onPress: remove },
        { text: "Try Again", onPress: again },
      ]);
    }
  };
  return (
    <Pressable onPress={open} hitSlop={11} accessibilityRole="button" accessibilityLabel="Not sent" accessibilityHint="Try again, or delete it">
      <Icon name="error" size={22} color={t.danger} />
    </Pressable>
  );
}

/** What a reply quotes, inside its bubble: whose and their first line, as chat apps show it; tapping goes to it. */
function Quote({ who, quote, onAccent, onPress }: { who: string | undefined; quote: string; onAccent: boolean; onPress: (() => void) | undefined }) {
  const t = useTheme();
  const ink = onAccent ? t.onAccentDeep : t.accent;
  return (
    <Pressable disabled={onPress === undefined} onPress={onPress} accessibilityRole="button" accessibilityLabel={who === undefined ? `Answers: ${quote}` : `Reply to ${who}: ${quote}`} style={[styles.quote, { backgroundColor: onAccent ? "rgba(255,255,255,0.18)" : t.accentSoft }]}>
      <View style={[styles.quoteRule, { backgroundColor: ink }]} />
      <View style={styles.quoteText}>
        {who === undefined ? null : (
          <Text style={[type.footnote, styles.strong, { color: ink }]} numberOfLines={1}>
            {who}
          </Text>
        )}
        <Text style={[type.footnote, { color: onAccent ? t.onAccentDeep : t.label }]} numberOfLines={1}>
          {quote}
        </Text>
      </View>
    </Pressable>
  );
}

/** A text bubble that lifts with its menu when held: Reply, Copy, Select Text. */
function HeldBubble({
  bubble,
  text,
  mine,
  when,
  target,
  more,
  actions,
  onPress,
  said,
}: {
  bubble: ReactNode;
  text: string;
  mine: boolean;
  /** Past Reply, Copy and Select Text: Pin or Unpin (moreActions). */
  more?: readonly MenuItem[] | undefined;
  /** When it was sent, in full: the menu's title. */
  when: string;
  /** Who wrote it and when, for VoiceOver, which reads it as Messages does: "Ada, the words, 9:41". */
  said: Said;
  /** The hub's message and bubble a reply names; none for a send it doesn't have yet. */
  target: { id: string; part: number; who: string } | undefined;
  actions: ThreadActions;
  onPress?: (() => void) | undefined;
}) {
  const menu = useMemo<MenuItem[]>(
    () => [
      ...(target === undefined || actions.closed ? [] : [{ label: "Reply", icon: "reply" as const, instant: true, onPress: () => actions.reply({ ...target, quote: quoteOf(text) }) }]),
      {
        label: "Copy",
        icon: "copy",
        onPress: () => {
          void Clipboard.setStringAsync(text);
          haptics.success();
        },
      },
      { label: "Select Text", icon: "select", presents: true, onPress: () => actions.selectText(text) },
      ...(more ?? []),
    ],
    [actions, more, target, text],
  );
  const voice = useMemo(
    () =>
      bubbleActions(text).map((a) => ({
        label: a.label,
        onPress: a.t === "open" ? () => void Linking.openURL(a.url) : () => void Clipboard.setStringAsync(a.text).then(() => announce("Copied")),
      })),
    [text],
  );
  const label = useMemo(() => bubbleLabel(said.who, spokenText(text), said.at), [said.who, said.at, text]);
  return (
    <HoldMenu
      items={menu}
      title={when}
      accessibilityLabel={label}
      voiceActions={voice}
      radius={BUBBLE_RADIUS}
      align={mine ? "right" : "left"}
      preview={bubble}
      onPress={onPress}
      accessibilityRole={onPress === undefined ? undefined : "button"}
      accessibilityHint={onPress === undefined ? undefined : "Sends it again"}
    >
      {bubble}
    </HoldMenu>
  );
}

/** Who wrote a message, and its time of day. */
interface Said {
  readonly who: string;
  readonly at: string;
}

/** A bubble's corners (ui/Bubble.tsx), and a picture's or a file's (ui/Media.tsx): the shape it lifts in. */
const BUBBLE_RADIUS = metrics.radius;

/** A picture or a file in the thread; held, it lifts with Reply and Share. */
function MediaView({
  bubble,
  chatKey,
  mine,
  actions,
  when,
  target,
  more,
  said,
}: {
  bubble: BubbleData;
  chatKey: Key;
  mine: boolean;
  actions: ThreadActions;
  when: string;
  target?: { id: string; part: number; who: string } | undefined;
  more?: readonly MenuItem[] | undefined;
  said: Said;
}) {
  const session = useSession();
  if (bubble.kind !== "image" && bubble.kind !== "file") return null;
  const menu: MenuItem[] = [
    ...(target === undefined || actions.closed ? [] : [{ label: "Reply", icon: "reply" as const, instant: true, onPress: () => actions.reply({ ...target, quote: bubble.kind === "image" ? `Photo: ${bubble.name}` : bubble.name }) }]),
    {
      label: "Share",
      icon: "share",
      presents: true,
      onPress: () =>
        void session.attachment(chatKey, bubble.attachmentId).then((a) => {
          if (a.ok) void shareFile(a.output).catch(() => undefined);
        }),
    },
    ...(more ?? []),
  ];
  const view = (held: boolean) =>
    bubble.kind === "image" ? (
      <ImageBubble chatKey={chatKey} attachmentId={bubble.attachmentId} name={bubble.name} known={bubble.aspect} onOpen={held ? () => undefined : actions.openImage} />
    ) : (
      <FileBubble chatKey={chatKey} attachmentId={bubble.attachmentId} name={bubble.name} mime={bubble.mime} bytes={bubble.bytes} mine={mine} />
    );
  return (
    <HoldMenu
      items={menu}
      title={when}
      radius={BUBBLE_RADIUS}
      align={mine ? "right" : "left"}
      preview={() => view(true)}
      accessibilityLabel={bubbleLabel(said.who, bubble.kind === "image" ? `Photo, ${bubble.name}` : `File, ${bubble.name}`, said.at)}
    >
      {view(false)}
    </HoldMenu>
  );
}

/** Several pictures as one strip (ui/Media.tsx); held, it lifts with Reply. A tile opens the viewer on its picture. */
function StripView({
  pictures,
  chatKey,
  mine,
  actions,
  when,
  target,
  more,
  said,
}: {
  pictures: readonly Picture[];
  chatKey: Key;
  mine: boolean;
  actions: ThreadActions;
  when: string;
  target?: { id: string; part: number; who: string } | undefined;
  more?: readonly MenuItem[] | undefined;
  said: Said;
}) {
  const what = `${String(pictures.length)} photos`;
  const menu: MenuItem[] = [...(target === undefined || actions.closed ? [] : [{ label: "Reply", icon: "reply" as const, instant: true, onPress: () => actions.reply({ ...target, quote: `Photos: ${what}` }) }]), ...(more ?? [])];
  const view = (held: boolean) => <ImageStrip chatKey={chatKey} images={pictures} onOpen={held ? () => undefined : actions.openImage} />;
  return (
    <HoldMenu items={menu} title={when} radius={BUBBLE_RADIUS} align={mine ? "right" : "left"} preview={() => view(true)} accessibilityLabel={bubbleLabel(said.who, what, said.at)}>
      {view(false)}
    </HoldMenu>
  );
}

/**
 * What was sent with a message: two or more pictures as one strip ahead of the other files, one picture as itself.
 * Each in a view of its own, the last's holding `wait` (the mark of a slow send): one tree from sending to sent.
 */
function SentFiles({ files, wait, ...rest }: { files: readonly BubbleData[]; wait?: ReactNode; chatKey: Key; mine: boolean; actions: ThreadActions; when: string; target?: { id: string; part: number; who: string } | undefined; more?: readonly MenuItem[] | undefined; said: Said }) {
  const strip = sentStrip(files);
  const loose = strip === undefined ? files : files.filter((b) => b.kind !== "image");
  const shown: ReactNode[] = [...(strip === undefined ? [] : [<StripView key="strip" pictures={strip} {...rest} />]), ...loose.map((b, i) => <MediaView key={`f${String(i)}`} bubble={b} {...rest} />)];
  return (
    <>
      {shown.map((node, i) => (
        <View key={i}>
          {node}
          {i === shown.length - 1 ? wait : null}
        </View>
      ))}
    </>
  );
}

/** A share link's card: Open Preview opens it signed in, in the in-app browser. One on fleetd's computers says the link
 * keeps that computer running, from the link as `share_links_list` has it. */
function PreviewCard({ name, label, port }: { name: string; label: string | undefined; port: number | undefined }) {
  const t = useTheme();
  const session = useSession();
  const [busy, setBusy] = useState(false);
  // Nothing answered on its port at the last tap: the card says so, with Restart when its agent shared the command.
  const [stopped, setStopped] = useState<Stopped | undefined>();
  const list = useRead(() => session.call("share_links_list", {}), [session]).value;
  const link = list?.ok === true ? list.output.links.find((l) => l.name === name) : undefined;
  const kept = link === undefined || stopped !== undefined ? undefined : keptRunning(link.machineId);
  const restart = stopped?.restartable === true;
  const note = stopped === undefined ? undefined : (stopped.why ?? (stopped.restartable ? undefined : "Ask the agent to share it again"));
  const open = () => {
    if (busy) return;
    haptics.tap();
    setBusy(true);
    void openPreview(session, name, "/", restart)
      .then(setStopped)
      .finally(() => setBusy(false));
  };
  const title = label ?? (port === undefined ? "Preview" : `Preview of port ${String(port)}`);
  const line = busy ? (restart ? "Restarting…" : "Opening…") : stopped !== undefined ? "Preview stopped" : port === undefined ? "Open Preview" : `Open Preview on Port ${String(port)}`;
  return (
    <Pressable
      accessibilityRole={restart ? "button" : "link"}
      accessibilityLabel={restart ? `Restart preview: ${title}` : stopped !== undefined ? `Preview stopped: ${title}` : `Open preview: ${title}`}
      onPress={open}
      style={styles.blockCard}
    >
      {({ pressed }) => (
        <Card style={[styles.previewCard, pressed && styles.pressed]}>
          <View style={styles.previewRow}>
            <View style={[styles.prIcon, { backgroundColor: t.blue }]}>
              <Icon name="browser" size={18} color="#FFFFFF" weight="semibold" />
            </View>
            <View style={styles.grow}>
              <Text style={[type.subhead, styles.strong, { color: t.label }]} numberOfLines={2}>
                {title}
              </Text>
              <Text style={[type.footnote, { color: stopped !== undefined && !busy ? t.warning : t.secondary }]} numberOfLines={1}>
                {line}
              </Text>
            </View>
            {busy ? <ActivityIndicator color={t.tertiary} /> : <Icon name="external" size={14} color={t.tertiary} weight="semibold" />}
          </View>
          {/* Under the whole row, the card's full width, so it keeps to two lines. */}
          {kept === undefined ? null : <Text style={[type.footnote, { color: t.secondary }]}>{kept}</Text>}
          {note === undefined ? null : <Text style={[type.footnote, { color: t.secondary }]}>{note}</Text>}
          {restart ? (
            <View style={styles.previewRow}>
              <Button label="Restart" kind="tinted" size="small" icon="reload" busy={busy} onPress={open} />
            </View>
          ) : null}
        </Card>
      )}
    </Pressable>
  );
}

function BubbleView({
  bubble,
  canAnswer,
  chatKey,
  actions,
  target,
  more,
  when,
  fit,
  said,
  answers,
  holdsBlocks = true,
  mentioned = false,
  chips,
  mentions,
  onMentionPress,
}: {
  bubble: BubbleData;
  canAnswer: boolean;
  chatKey: Key;
  actions: ThreadActions;
  target: { id: string; part: number; who: string } | undefined;
  more: readonly MenuItem[] | undefined;
  when: string;
  /** The words take only their longest line's width: not while they still stream in. */
  fit: boolean;
  said: Said;
  /** The person's message it answers, quoted over its words; tapping the quote goes to it. */
  answers?: Answers | undefined;
  holdsBlocks?: boolean;
  mentioned?: boolean;
  chips?: readonly DraftChip[] | undefined;
  mentions?: readonly BubbleMention[] | undefined;
  onMentionPress?: ((mention: BubbleMention) => void) | undefined;
}) {
  const t = useTheme();
  switch (bubble.kind) {
    case "text":
      return (
        <HeldBubble
          actions={actions}
          mine={false}
          when={when}
          said={said}
          text={bubble.text}
          target={target}
          more={more}
          bubble={
            answers === undefined && jumbo(bubble.text) > 0 ? (
              <Jumbo side="them" text={bubble.text} count={jumbo(bubble.text)} />
            ) : (
              <Bubble side="them" mentioned={mentioned}>
                {answers === undefined ? null : <Quote who={answers.by} quote={answers.quote} onAccent={false} onPress={() => actions.jumpTo(answers.messageId)} />}
                <Markdown text={bubble.text} ink={t.label} fit={fit} streaming={!fit} holdsBlocks={holdsBlocks} chips={chips} mentions={mentions} onMentionPress={onMentionPress} />
              </Bubble>
            )
          }
        />
      );
    case "image":
    case "file":
      return <MediaView bubble={bubble} chatKey={chatKey} mine={false} actions={actions} when={when} target={target} more={more} said={said} />;
    case "ask":
      return (
        <View style={styles.ask}>
          <Bubble side="them">
            <Markdown text={bubble.question} ink={t.label} fit />
          </Bubble>
          {bubble.dismissed ? <Text style={[type.footnote, { color: t.secondary }]}>{bubble.connected && bubble.connect ? connectedLine(bubble.connect.connect) : "Closed"}</Text> : !actions.closed && (canAnswer || bubble.connect) && target ? (
            <View style={styles.options}>
              {bubble.connect ? <ConnectButton ask={bubble.connect} /> : bubble.options.map((o) => (
                <Button
                  key={o}
                  label={o}
                  wrap
                  kind="tinted"
                  size="small"
                  onPress={() => {
                    haptics.tap();
                    actions.answer(o, target);
                  }}
                />
              ))}
              <DismissAsk chatKey={chatKey} messageId={target.id} part={target.part} />
            </View>
          ) : null}
        </View>
      );
    case "pr":
      return <PrCard repo={bubble.repo} number={bubble.number} title={bubble.title} onOpen={() => actions.openPr(bubble.repo, bubble.number, bubble.title)} />;
    case "preview":
      return <PreviewCard name={bubble.name} label={bubble.label} port={bubble.port} />;
    case "checklist": {
      const done = bubble.items.filter((i) => i.done).length;
      return (
        <Card style={styles.blockCard}>
          <View style={styles.cardHead}>
            <Text style={[type.subhead, styles.strong, styles.grow, { color: t.label }]}>{bubble.title ?? "Checklist"}</Text>
            <Text style={[type.footnote, { color: t.secondary }]}>
              {done}/{bubble.items.length}
            </Text>
          </View>
          <View style={[styles.progressTrack, { backgroundColor: t.fillQuiet }]}>
            <View style={[styles.progressFill, { backgroundColor: t.success, width: `${String(bubble.items.length === 0 ? 0 : Math.round((done / bubble.items.length) * 100))}%` }]} />
          </View>
          <View style={styles.checklist}>
            {bubble.items.map((i, n) => (
              <View key={n} style={styles.check} accessible accessibilityLabel={`${i.done ? "Done" : "To do"}: ${i.text}`}>
                <Icon name={i.done ? "check" : "unchecked"} size={20} color={i.done ? t.success : t.tertiary} />
                <Text style={[type.subhead, styles.grow, { color: i.done ? t.secondary : t.label }]}>{i.text}</Text>
              </View>
            ))}
          </View>
        </Card>
      );
    }
    case "table":
      return (
        <Card style={styles.blockCard}>
          {bubble.title === undefined ? null : <Text style={[type.subhead, styles.strong, { color: t.label }]}>{bubble.title}</Text>}
          <Grid header={bubble.columns.map(parseInline)} rows={bubble.rows.map((r) => r.map(parseInline))} ink={t.label} rule={t.separator} ground={t.surface} bleed={space.lg} />
        </Card>
      );
    case "chart":
      return (
        <View style={styles.blockCard}>
          <ReportBlock kind="chart" source={bubble.source} ground={t.surface} code={null} />
        </View>
      );
    case "block":
      return (
        <Card style={[styles.blockCard, styles.pr]}>
          <Icon name="block" size={18} color={t.secondary} />
          <Text style={[type.subhead, styles.grow, { color: t.secondary }]}>{bubble.text}</Text>
        </Card>
      );
  }
}

/** A bubble's menu past Reply, Copy and Select Text: Pin or Unpin. */
const moreActions = (actions: ThreadActions, messageId: string, pinned: boolean): readonly MenuItem[] | undefined => {
  const pin = actions.pin;
  return pin === undefined ? undefined : [{ label: pinned ? "Unpin" : "Pin", icon: pinned ? "unpin" : "pin", onPress: () => pin(messageId, !pinned) }];
};

/** The menu of a bubble that asks in the lead's own words and still waits: Dismiss Question, then the rest. */
const dismissAction = (actions: ThreadActions, messageId: string, part: number, more: readonly MenuItem[] | undefined): readonly MenuItem[] | undefined => {
  const { dismiss } = actions;
  return dismiss === undefined ? more : [{ label: "Dismiss Question", icon: "close", onPress: () => dismiss(messageId, part) }, ...(more ?? [])];
};

function Event({ text, icon }: { text: string; icon?: "approvals" | "lock" }) {
  const t = useTheme();
  return (
    <View style={styles.event}>
      {icon === undefined ? null : <Icon name={icon} size={13} color={t.secondary} />}
      <Text style={[type.footnote, styles.eventText, { color: t.secondary }]}>{text}</Text>
    </View>
  );
}

/** A bot memory line held for an admin's OK: its quiet line, and Review, to the bot's Memory where an admin keeps it. */
function HeldLine({ text, onPress }: { text: string; onPress: () => void }) {
  const t = useTheme();
  return (
    <View style={styles.event}>
      <Text style={[type.footnote, styles.eventText, styles.shrink, { color: t.secondary }]}>{text}</Text>
      <Pressable accessibilityRole="link" accessibilityLabel="Review" accessibilityHint="Opens the bot's memory" onPress={onPress} hitSlop={8} style={({ pressed }) => pressed && { opacity: PRESSED_OPACITY }}>
        <Text style={[type.footnote, { color: t.link }]}>Review</Text>
      </Pressable>
    </View>
  );
}

/** Its lead saved or changed one of its skills: one quiet line, the skill's name in the accent, that opens it. */
function SkillLine({ saved, onPress }: { saved: SkillSaved; onPress: () => void }) {
  const t = useTheme();
  const what = saved.installed !== undefined ? "Installed a skill" : saved.created ? "Saved a skill" : "Updated a skill";
  return (
    <Pressable accessibilityRole="link" accessibilityLabel={`${what}: ${saved.name}. ${saved.why}`} accessibilityHint="Opens the skill" onPress={onPress} hitSlop={6} style={({ pressed }) => [styles.event, pressed && { opacity: PRESSED_OPACITY }]}>
      <Icon name="sparkles" size={13} color={t.secondary} />
      <Text style={[type.footnote, styles.eventText, styles.shrink, { color: t.secondary }]} numberOfLines={1}>
        {what}: <Text style={[styles.skillName, { color: t.link }]}>{saved.name}</Text>
      </Text>
    </Pressable>
  );
}

/** A bubble's words to select a part of, in a sheet, as chat apps' Select Text. */
function SelectText({ text, onClose }: { text: string | null; onClose: () => void }) {
  const t = useTheme();
  if (text === null) return null;
  return (
    <Modal visible animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
      <SheetRoom style={[styles.fill, { backgroundColor: t.bg }]} onAccessibilityEscape={onClose}>
        <View style={styles.sheetHead}>
          <Text style={[type.headline, { color: t.label }]}>Select Text</Text>
          <Button label="Done" kind="plain" onPress={onClose} />
        </View>
        <TextInput
          value={text}
          selectionColor={t.accent}
          editable={false}
          multiline
          scrollEnabled
          contextMenuHidden={false}
          style={[type.body, styles.selectable, { color: t.label }]}
          accessibilityLabel="Message text"
        />
      </SheetRoom>
    </Modal>
  );
}

/** In the composer's place on a bot nobody can write to: who archived it, with Unarchive, or who deleted it. */
function PutAway({ words, project, bottomInset, onHeight }: { words: string; project?: ProjectSummary; bottomInset: number; onHeight: (height: number) => void }) {
  const t = useTheme();
  const session = useSession();
  const [busy, setBusy] = useState(false);
  const bringBack = (p: ProjectSummary) => {
    setBusy(true);
    void setArchived(session, p, false).then((r) => {
      setBusy(false);
      if (!r.ok) return Alert.alert(`Couldn't bring back ${p.title}`, errorWords(r.error));
      haptics.success();
    });
  };
  return (
    <View style={[styles.putAwayBar, { paddingBottom: Math.max(bottomInset, space.sm) }]} onLayout={(e: LayoutChangeEvent) => onHeight(e.nativeEvent.layout.height)}>
      <Glass style={styles.putAway}>
        <Text style={[type.subhead, styles.putAwayWords, { color: t.secondary }]}>{words}</Text>
        {project === undefined ? null : <Button label="Unarchive" kind="plain" size="small" busy={busy} onPress={() => bringBack(project)} />}
      </Glass>
    </View>
  );
}

const styles = StyleSheet.create({
  putAwayBar: { paddingHorizontal: space.md, paddingTop: space.sm },
  putAway: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: space.sm, minHeight: 44, borderRadius: 44 / 2, borderCurve: "continuous", paddingHorizontal: space.md },
  putAwayWords: { flexShrink: 1, paddingVertical: space.sm },
  fill: { flex: 1 },
  hidden: { opacity: 0 },
  list: { paddingHorizontal: metrics.margin, flexGrow: 1 },
  emptyThread: { flex: 1, alignItems: "center", justifyContent: "center", gap: space.sm, paddingHorizontal: space.xl, transform: [Platform.OS === "android" ? { scale: -1 } : { scaleY: -1 }] },
  emptyAct: { marginTop: space.sm },
  center: { textAlign: "center" },
  starters: { alignSelf: "stretch", gap: space.sm, marginTop: space.lg },
  startersUnder: { paddingHorizontal: space.lg },
  starter: { borderRadius: shape.highlight, borderCurve: "continuous", paddingHorizontal: space.lg, paddingVertical: 12 },
  older: { paddingVertical: space.md },
  olderError: { paddingHorizontal: space.lg, textAlign: "center" },
  error: { position: "absolute", left: 0, right: 0, paddingHorizontal: space.lg, paddingVertical: space.xs, textAlign: "center" },
  bar: { position: "absolute", left: 12, right: 12, height: BAR_BUTTON, flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginTop: 22 - BAR_BUTTON / 2 },
  barButton: { width: BAR_BUTTON, height: BAR_BUTTON, borderRadius: BAR_BUTTON / 2 },
  barHit: { flex: 1, alignItems: "center", justifyContent: "center" },
  androidListBtn: { width: 40, height: 40, alignItems: "center", justifyContent: "center", marginRight: space.xs },
  titleRow: { flexDirection: "row", alignItems: "stretch", gap: 6, flexShrink: 1 },
  titleShrink: { flexShrink: 1 },
  titleGlass: { borderRadius: shape.float, borderCurve: "continuous" },
  title: { flexDirection: "row", alignItems: "center", gap: space.sm, maxWidth: 240, paddingLeft: 6, paddingRight: space.lg, paddingVertical: 5 },
  titleText: { flexShrink: 1 },
  titleName: { flexDirection: "row", alignItems: "center", gap: 3 },
  titleNameText: { flexShrink: 1 },
  // As much room above as below: the group under it adds its own gap (bubble.ts burstGap) to this one's foot.
  timeRow: { alignItems: "center", marginTop: space.lg, marginBottom: space.lg - metrics.burstGap },
  unreadBar: { alignItems: "center", paddingVertical: 5, marginTop: space.md, marginHorizontal: -space.md },
  strong: { fontWeight: "600" },
  groupGap: { marginTop: metrics.burstGap },
  tightGap: { marginTop: metrics.gap },
  litRow: { borderRadius: shape.group },
  me: { alignItems: "flex-end", paddingLeft: 56, gap: metrics.gap },
  mineRow: { flexDirection: "row", alignItems: "center", gap: space.sm, maxWidth: "100%" },
  mineBubble: { flexShrink: 1 },
  // Beside the bubble's foot, in the row's left margin: out of the layout.
  wait: { position: "absolute", right: "100%", bottom: 5, paddingRight: space.sm },
  note: { marginTop: 3, marginRight: 4, textAlign: "right", flexShrink: 1 },
  noteRow: { flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: space.sm, maxWidth: "100%" },
  them: { alignItems: "flex-start", paddingRight: 56, gap: metrics.gap },
  // The header: avatar, name and a direct reply's envelope 4 apart, the group's room above it and the bubble 4 under it.
  header: { flexDirection: "row", alignItems: "center", alignSelf: "flex-start", gap: space.xs, marginTop: metrics.burstGap, paddingRight: 56 },
  headerName: { flexShrink: 1, lineHeight: HEADER_AVATAR },
  continuation: { alignSelf: "flex-start" },
  source: { position: "absolute", right: 24, top: 0, width: 32, height: 42, justifyContent: "center", alignItems: "center" },
  senderName: { flexShrink: 1 },
  mentionMeta: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 4, marginTop: 2 },
  mentionMetaRight: { justifyContent: "flex-end", marginRight: 4 },
  mentionMetaLeft: { justifyContent: "flex-start", marginLeft: 4 },
  mentionMetaTarget: { flexDirection: "row", alignItems: "center", gap: 4 },
  quote: { flexDirection: "row", gap: space.sm, borderRadius: shape.quote, borderCurve: "continuous", paddingVertical: 4, paddingRight: space.sm, marginBottom: 6, marginTop: 2, overflow: "hidden" },
  quoteRule: { width: 3 },
  quoteText: { flexShrink: 1 },
  ask: { gap: space.sm, alignItems: "flex-start" },
  options: { flexDirection: "row", flexWrap: "wrap", gap: space.sm },
  card: { marginHorizontal: -2 },
  blockCard: { alignSelf: "stretch", marginVertical: 2 },
  pr: { flexDirection: "row", alignItems: "center", gap: space.md, paddingVertical: space.md },
  prIcon: { width: 32, height: 32, borderRadius: shape.tile, borderCurve: "continuous", alignItems: "center", justifyContent: "center" },
  previewCard: { paddingVertical: space.md, gap: space.sm },
  previewRow: { flexDirection: "row", alignItems: "center", gap: space.md },
  grow: { flex: 1 },
  pressed: { opacity: 0.7 },
  cardHead: { flexDirection: "row", alignItems: "baseline" },
  progressTrack: { height: 4, borderRadius: shape.bar, overflow: "hidden" },
  progressFill: { height: 4, borderRadius: shape.bar },
  checklist: { gap: space.sm },
  check: { flexDirection: "row", alignItems: "center", gap: space.sm },
  event: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 5, marginVertical: space.sm, paddingHorizontal: space.xl },
  eventText: { textAlign: "center" },
  shrink: { flexShrink: 1 },
  capsuleRow: { position: "absolute", left: 0, right: 0, alignItems: "center" },
  skillName: { fontWeight: "600" },
  topEdge: { position: "absolute", top: 0, left: 0, right: 0 },
  topFade: { position: "absolute", top: 0, left: 0, right: 0 },
  bottomFade: { position: "absolute", bottom: 0, left: 0, right: 0 },
  dock: { position: "absolute", top: 0, left: 0, right: 0, bottom: 0, justifyContent: "flex-end" },
  // Clear of the scroll-down button on the right.
  turnBand: { position: "absolute", left: space.md, right: space.md + 44 + space.sm },
  down: { position: "absolute", right: space.md },
  downButton: { minWidth: 44, height: 44, borderRadius: 44 / 2 },
  downHit: { flex: 1, minWidth: 44, alignItems: "center", justifyContent: "center" },
  // Sent: a pill, its word before the arrow.
  downSent: { flexDirection: "row", gap: space.xs, paddingHorizontal: space.md },
  downSentText: { fontWeight: "600" },
  downCount: { position: "absolute", top: -6, alignSelf: "center", minWidth: 20, height: 20, borderRadius: 20 / 2, paddingHorizontal: 5, alignItems: "center", justifyContent: "center" },
  downCountText: { fontWeight: "600" },
  sheetHead: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingLeft: space.lg, paddingRight: space.sm, paddingVertical: space.sm },
  selectable: { flex: 1, paddingHorizontal: space.lg, paddingTop: space.sm },
});

/** A chat's first messages drawn, its newest page, and each message you send, for a measuring build (openPerf.ts). */
const chatDrawn = (drawn: { shown: boolean; page: boolean; sends: number }, key: Key, chat: { readonly cached?: boolean | undefined; readonly loaded: boolean; readonly messages: readonly unknown[] }, rows: number, sends: number): void => {
  // A message you sent, drawn on its way.
  if (drawn.sends >= 0 && sends > drawn.sends) perfMark("bubble", { key });
  drawn.sends = sends;
  if (rows === 0) return;
  if (!drawn.shown) {
    drawn.shown = true;
    perfMark("shown", { key, cached: chat.cached === true, messages: chat.messages.length });
  }
  if (!drawn.page && chat.loaded) {
    drawn.page = true;
    perfMark("page", { key, messages: chat.messages.length });
  }
};
