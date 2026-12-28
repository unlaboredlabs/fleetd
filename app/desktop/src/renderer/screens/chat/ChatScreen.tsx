// A project's lead chat, the app's main surface (lead-chat spec §1): the conversation with the project's lead, fleet
// activity quietly inside it (PR and merge one-liners), the two inline items chat can't carry (a secret, a gated
// command), and the composer, which has the cursor as soon as the chat opens. The composer floats as a glass island
// over the conversation, which runs on behind it and keeps clear of it at its end; in a band just over it, the island
// (what the lead does now, the agents at work, a red main as a dot; Island.tsx), and a capsule saying what needs you
// (what the lead waits on you for, a block, what there is to look at), shown only when something does.
// The conversation scrolls on under the window's top row too, where the chat's pill floats as a glass capsule: its
// picture and name, which opens and closes the project's panel (its agents, PRs, checklist and a way to its settings);
// an empty chat asks what to do. It opens where you stopped reading, under a "New" divider.
import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { BubbleActionsContext, type BubbleActions, type ReplyTarget } from "./actions";
import { ChevronLeft, Square } from "lucide-react";
import { Button, ContextMenuItem, FrameTitle, IdChip, markShown, onPhone, preloadable, preloadWhenIdle, StatusChip, Text, toast } from "../../ui";
import { hubKey, useCloudTeam, useData, useDataLayer } from "../../src/data/react";
import { selectCanStop, selectLeadAtWork, selectNeedsYou } from "../../src/data/selectors";
import { seenOf } from "../../src/data/seen";
import { projectKey } from "../../src/data/store";
import { Boundary } from "../../src/Boundary";
import { useNow } from "../live";
import { AttentionLine } from "./Attention";
import { lookingAt, sameLooks, waitingOn, type LookAt } from "./attentionModel";
import { hideWait, useHiddenWait } from "./hiddenWait";
import { leadLastTurnSince, leadLastTurnUntil, leadLastTurnWorkedMs, leadTurnUntil } from "./activity";
import { ChatList } from "./ChatList";
import { Island, SimpleIsland } from "./Island";
import { useScreenTimes, withScreens } from "./screenRows";
import { useChatData } from "./data";
import { CONNECT_MODEL_FIX } from "./ConnectModel";
import { foldRuns, localIdOf } from "./systemLines";
import { pageStorage, takePlace } from "./keptPlace";
import { heldLabel, isMine, prepareRows, rowIndexOf, type PreparedRows, type Row } from "./model";
import { ChatComposer } from "./Composer";
import { stopFailed } from "./composerModel";
import { PinCapsule, useFindPins, useGoTo, usePinActions, usePins } from "./pins/pins";
import { listView, panelRoute } from "../shell/routes";
import type { ProjectRef } from "./slots";
import { useAsOfWords } from "../shell/offline";
import { ProjectAvatar } from "../projects/ProjectAvatar";
import { staysCard } from "../inline/local";
import { InboxItem, InboxTray, useInboxOn, useInboxView, withoutReplies } from "../inbox/on";
import { useJustDone } from "../projects/botState";
import { archivedWords, deletedWords, isArchived } from "../projects/model";
import { navigate } from "../shell/navigation";
import { projectPanel, usePanelHandle } from "../shell/panel";
import { useCommands } from "../palette";
import { display } from "../../../shared/shortcuts";
import { onlyHello } from "../../../shared/simpleBot";
import { usePersonNames } from "../admin/names";
import { useHubRole, useSettledAdministers } from "../admin/role";
import { useBlockedFixes } from "./blockedFixes";
import { nextHeard, type Heard } from "./heard";
import { arrivalsOf, type Arrivals, type ChatItem } from "../../src/data/chat";
import c from "./composer.module.css";
import s from "./view.module.css";

/** The search field preloads once idle so the first ⌘F opens without waiting on a chunk fetch. */
const Find = preloadable(() => import("./find/Find").then((m) => m.Find));
preloadWhenIdle(Find);
/** What a chat with nothing said in it shows: the first chat has messages, so it comes once idle, before a new bot opens. */
const EmptyChat = preloadable(() => import("./EmptyChat").then((m) => m.EmptyChat));
preloadWhenIdle(EmptyChat);
/** The bot's live screens over the composer, and the one asking for you: loaded only while one is live. */
const ScreensPill = lazy(() => import("./ScreensPill").then((m) => ({ default: m.ScreensPill })));

/** The gap between the conversation's last row and the island's band, px (--space-2). */
const ISLAND_CLEAR = 8;
/** Remembered island pill height and inset across bot switches so a newly opened chat starts at the exact room without forced synchronous layout. */
let lastIsland: { readonly pillH: number; readonly room: number } | undefined;

/** Registers chat palette commands only while this chat is the active screen so cached hidden chats never collide. */
function ChatCommands({
  settingsShown,
  findOn,
  projectKey: key,
  onFind,
}: {
  settingsShown: boolean;
  findOn: boolean;
  projectKey: string;
  onFind: () => void;
}) {
  useCommands(
    [
      {
        id: "chat.projectSettings",
        title: "Settings for this bot",
        detail: "Its connections, sign-ins, approvals and memory",
        group: "actions",
        keywords: ["preferences", "configure"],
        enabled: () => settingsShown,
        run: () => navigate({ id: "settings", tab: "projects", for: key }),
      },
      {
        id: "chat.find",
        title: "Find in this chat",
        detail: "Search the whole conversation",
        group: "actions",
        keywords: ["search", "find", "look up"],
        enabled: () => findOn,
        run: onFind,
      },
    ],
    [findOn],
  );
  return null;
}

const EMPTY_LOOKS: ReadonlySet<string> = new Set();

export const ChatScreen = memo(function ChatScreen({ project: projectProp, message, active = true }: { project: ProjectRef; message?: string; active?: boolean }) {
  const project = useMemo(
    () => ({ machineId: projectProp.machineId, projectId: projectProp.projectId }),
    [projectProp.machineId, projectProp.projectId],
  );
  const data = useChatData(project);
  // Out of reach, between attempts or during one after a failure (not the first connect, which is loading).
  const offline = useData((d) => !d.fresh && (d.hub.phase === "retrying" || (d.hub.phase === "connecting" && d.hub.attempt > 0)));
  const [sent, setSent] = useState(0);
  // A reply sent: the chat keeps its place, so the next older bubble can be answered too.
  const [replied, setReplied] = useState(0);
  /**
   * Show: a message brought into view (again on each press). From the waiting line, what the lead waits on, with its
   * bubble and when, for the mark.
   */
  const [shown, setShown] = useState<{ id: string; n: number; part?: string | undefined; at?: number; top?: number }>();
  const needsYou = useData(selectNeedsYou(projectKey(project)));
  const view = data.view;
  const asOf = useAsOfWords(view?.asOf);
  const cloud = useCloudTeam();
  // The first connect's quiet seconds: what the cache held shows plainly, its offline word only after them.
  const starting = useData((d) => d.starting);
  const workedSince = useData((d) => leadLastTurnSince(d, projectKey(project)));
  const workedUntil = useData((d) => leadLastTurnUntil(d, projectKey(project)));
  const workedMs = useData((d) => leadLastTurnWorkedMs(d, projectKey(project)));
  const worked = useMemo(
    () => (workedSince === undefined || workedUntil === undefined ? undefined : { since: workedSince, until: workedUntil, ...(workedMs === undefined ? {} : { ms: workedMs }) }),
    [workedSince, workedUntil, workedMs],
  );
  // What you had seen when the chat opened (and each time a pooled chat becomes active again), read during render
  // before the sidebar marks it seen, and its newest seq once known: only messages already there then are new, never
  // those arriving while it's open.
  const key = projectKey(project);
  const lastSeq = useData((d) => d.chatStates[key]?.lastSeq);
  const { hub } = useDataLayer();
  const reader = useData((d) => d.me);
  const [opened, setOpened] = useState(() => ({ seen: seenOf(reader, hubKey(hub, key)), last: lastSeq }));
  const [wasActive, setWasActive] = useState(active);
  const [prevMessage, setPrevMessage] = useState(message);
  const [visitSeq, setVisitSeq] = useState(0);
  const [finding, setFinding] = useState(0);
  if (active !== wasActive) {
    setWasActive(active);
    if (active) {
      const nextSeen = seenOf(reader, hubKey(hub, key));
      if (opened.seen !== nextSeen || opened.last !== lastSeq) setOpened({ seen: nextSeen, last: lastSeq });
      if (sent !== 0) setSent(0);
      if (shown !== undefined) setShown(undefined);
      if (finding !== 0) setFinding(0);
      if (prevMessage !== message) setPrevMessage(message);
      setVisitSeq((n) => n + 1);
    }
  } else {
    if (active && message !== prevMessage) {
      setPrevMessage(message);
      if (message !== undefined) {
        if (sent !== 0) setSent(0);
        if (shown !== undefined) setShown(undefined);
        setVisitSeq((n) => n + 1);
      }
    }
    if (opened.last === undefined && lastSeq !== undefined) setOpened({ ...opened, last: lastSeq });
  }
  const seenSeq = opened.seen !== undefined && opened.last !== undefined && opened.last > opened.seen ? opened.seen : undefined;
  // What comes in from here on enters with motion; what the chat opens with, and what a reconnect reads back, doesn't.
  const live = view !== undefined && !view.held;
  const [arrived, setArrived] = useState<Arrivals>();
  // Whose messages are yours: in a chat the team shares, someone else's show their name.
  const me = useHubRole().me?.personId;
  // Machines is the workspace's page: only an admin is sent to it.
  const admin = useSettledAdministers();
  const down = data.machineDown;
  const openMachine = down === undefined || !admin ? undefined : () => navigate({ id: "settings", tab: "hub.machines", machine: down });
  // Blocked for billing on fleetd's computers: an admin's way out, Billing, and a machine of their own, which runs free.
  const fixes = useBlockedFixes(data.blocked !== undefined && down === undefined && data.fix !== CONNECT_MODEL_FIX, admin, data.fix);
  const connect = data.fix === CONNECT_MODEL_FIX;
  const names = usePersonNames();
  const openItems = useData((d) => d.chatStates[key]?.openItems);
  if (view !== undefined && (arrived?.items !== view.items || arrived.live !== live)) {
    // Stamped as it comes in: a row mounted much later shows still.
    // eslint-disable-next-line react-hooks/purity
    setArrived(arrivalsOf(arrived, view.items, live, Date.now()));
  }
  const { times: screenTimes, live: screensLive } = useScreenTimes(project);
  const older = view?.hasOlder === true;
  const hubName = useData((d) => (d.hub.phase === "unpaired" ? "" : d.hub.hub));
  const windowedRows = view?.window?.hasNewer === true;
  const displayRows = useCallback(
    (rows: readonly Row[]) =>
      foldRuns(withScreens(rows, screenTimes, { hasOlder: older, newer: windowedRows }), (row) => staysCard(`${hubName}/${localIdOf(row) ?? ""}`)),
    [screenTimes, older, windowedRows, hubName],
  );
  const inboxOn = useInboxOn();
  const inbox = useInboxView(key);
  const input = useMemo(
    () =>
      view === undefined
        ? undefined
        : {
            items: inboxOn ? withoutReplies(view.items) : view.items,
            display: displayRows,
            hasOlder: view.hasOlder,
            loadingOlder: view.loadingOlder,
            held: view.held,
            offline: view.offline,
            worked,
            // Opened far back, nothing in it is new; its end reads on.
            seenSeq: view.window === undefined ? seenSeq : undefined,
            newer: view.window?.hasNewer === true ? { loading: view.window.loadingNewer } : undefined,
            me,
            names,
            // "Today" is read against the clock when the chat changes; nothing ticks while it's idle.
            // eslint-disable-next-line react-hooks/purity
            nowMs: Date.now(),
          },
    [view, inboxOn, worked, seenSeq, me, names, displayRows],
  );
  // Rows that say what they said keep their object, so a streamed word draws its own row and not the whole list.
  const [kept, setKept] = useState<PreparedRows>();
  const next = input === undefined ? undefined : kept?.from === input ? kept : prepareRows(kept, input);
  if (next !== kept) setKept(next);
  const rows = next?.rows;
  // The chat's first rows are what the app opened on: what waits for them (Settings' chunk, the web's side panel) may
  // load now. So may it when the chat couldn't be read: what the screen shows then is its error.
  const loaded = rows !== undefined || data.loadError !== undefined;
  useEffect(() => {
    if (loaded) markShown();
  }, [loaded]);
  const items = view?.items;
  const waiting = useMemo(
    // "asked at 09:02" (or "yesterday at …") is read when the chat changes; nothing ticks while it waits.
    // eslint-disable-next-line react-hooks/purity
    () => (needsYou === true && items !== undefined ? waitingOn(items, { older, open: openItems }, Date.now(), undefined, me) : undefined),
    [needsYou, items, older, openItems, me],
  );
  // Questions you dismissed are off the bar at once, before the hub has them so (hiddenWait).
  const hidden = useHiddenWait(hubKey(hub, key));
  const question = waiting?.question;
  const barWaiting = question !== undefined && question === hidden ? undefined : waiting;
  // Show to what isn't loaded yet (an approval pages back): older pages load until it is, or there are none.
  const away = shown !== undefined && items !== undefined && !items.some((i) => i.id === shown.id);
  // A page that failed stops it: no retrying in a loop.
  const layerOf = useDataLayer();
  const windowed = view?.window !== undefined;
  const loadOlder = useMemo(() => (windowed ? () => layerOf.chat.pageWindow(key, true) : data.loadOlder), [windowed, layerOf, key, data.loadOlder]);
  const halted = view?.loadingOlder === true || view?.error !== undefined;
  useEffect(() => {
    if (active && away && older && !halted) loadOlder();
  }, [active, away, older, halted, loadOlder]);
  const recall = useMemo(() => items?.findLast((i) => isMine(i, me) && i.text.trim() !== ""), [items, me]);
  // Once you send, the chat follows the newest message instead.
  const target = shown?.id ?? (sent === 0 ? message : undefined);
  // A notification or cross-bot link pointing at a message older than the latest page: jump straight to its window.
  const jumpedTo = useRef<{ readonly visit: number; readonly id: string } | undefined>(undefined);
  const missingMessage =
    active &&
    message !== undefined &&
    sent === 0 &&
    view !== undefined &&
    !view.held &&
    view.hasOlder &&
    !view.items.some((i) => i.id === message)
      ? message
      : undefined;
  useEffect(() => {
    if (missingMessage === undefined) return;
    if (jumpedTo.current?.visit === visitSeq && jumpedTo.current.id === missingMessage) return;
    jumpedTo.current = { visit: visitSeq, id: missingMessage };
    void layerOf.chat.jump(key, missingMessage);
  }, [missingMessage, visitSeq, layerOf, key]);
  useEffect(() => {
    if (!active && windowed) layerOf.chat.leaveWindow(key);
  }, [active, windowed, layerOf, key]);
  const newAt = sent === 0 ? rows?.findIndex((r) => r.kind === "new") : undefined;
  const openAt = rows === undefined ? undefined : target !== undefined ? rowIndexOf(rows, target) : newAt === -1 ? undefined : newAt;
  // A chat known to hold nothing (a bot just made: its state says no message yet) is empty before its first read too,
  // not "Loading the conversation…" for one that can't have anything.
  const empty = (view !== undefined && view.items.length === 0 && !view.hasOlder) || (view === undefined && lastSeq === 0);
  const summary = useData((d) => d.projects[key]);
  // Archived, or deleted while open: read, not written to, so nothing in it asks for words.
  const putAway = data.missing || (summary !== undefined && isArchived(summary));
  // Its hello is no reason to take the starters away: they stay under it until someone writes.
  const starters = !putAway && !empty && !connect && view !== undefined && view.window === undefined && !view.hasOlder && onlyHello(view.items);
  // No model connected: the empty chat or the line under your message says so, once.
  const askedModel = connect && (empty || view?.items.at(-1)?.author === "human");
  // Who a search's from: can name: the hub's people, and you.
  const who = useMemo(() => ({ people: [...names].map(([personId, name]) => ({ personId, name })), me }), [names, me]);
  const title = data.title ?? "";
  const deletedBy = useData((d) => d.deletedBy?.[key]);
  const simple = summary?.simpleMode === true;
  // Its bot: what the bar says, and done for a moment after the lead's turn ends.
  const turnUntil = useData((d) => leadTurnUntil(d, key));
  const skew = useData((d) => d.live.skewMs ?? 0);
  const justDone = useJustDone(turnUntil, skew);
  const held = view?.held === true;
  const bot = { needs: barWaiting !== undefined, blocked: !held && !connect && data.blocked !== undefined, done: justDone };
  // The lead's own turns (an agent's news, an automation) change nothing over the composer, Stop included (D855): any
  // turn stops from here, the title's right-click menu, as from the palette's lead.stop.
  const leadAtWork = useData(selectLeadAtWork(key));
  const canStop = useData(selectCanStop);
  const stoppable = leadAtWork === "live" && canStop;
  const stopLead = () => {
    void layerOf.chat.stop(key).then((o) => {
      if (o.t === "failed") toast({ title: `${title || "The bot"} wasn’t stopped`, description: stopFailed(o.error.code), tone: "warning", key: `stop:${key}` });
    });
  };
  const [replyTo, setReplyTo] = useState<ReplyTarget>();
  const cancelReply = useCallback(() => setReplyTo(undefined), []);
  const onSent = useCallback(
    (reply = false) => {
      setReplyTo(undefined);
      if (reply) {
        setReplied((n) => n + 1);
        return;
      }
      // Back to following the newest message, out of a window far back.
      layerOf.chat.leaveWindow(key);
      setShown(undefined);
      setSent((n) => n + 1);
    },
    [layerOf, key],
  );
  const layer = layerOf;
  // Search (⌘F) and pins. A hit or a pin opens the chat at its message, read around it when it is far back; Esc from
  // search goes back to where you were: the message you were reading, or the end.
  const findPins = useFindPins();
  const pins = usePins(project);
  const pinActions = usePinActions(project, pins);
  const place = useRef<(() => string | undefined) | undefined>(undefined);
  const back = useRef<{ readonly id: string | undefined } | null>(null);
  const goTo = useCallback(
    (id: string, remember: boolean) => {
      if (remember && back.current === null) back.current = { id: place.current?.() };
      void layer.chat.jump(key, id).then((error) => {
        if (error !== undefined) {
          toast({ title: "Couldn’t open that message", description: error.message, key: `jump:${id}` });
          return;
        }
        const at = Date.now();
        setShown((p) => ({ id, n: (p?.n ?? 0) + 1, at }));
      });
    },
    [layer, key],
  );
  const toEnd = useCallback(() => {
    layer.chat.leaveWindow(key);
    setShown(undefined);
    setSent((n) => n + 1);
  }, [layer, key]);
  const closeFind = useCallback(() => {
    setFinding(0);
    const was = back.current;
    back.current = null;
    if (was === null) return;
    if (was.id === undefined) toEnd();
    else {
      const id = was.id;
      void layer.chat.jump(key, id).then((error) => {
        // Not there (offline, a timeout): the chat stays where it is rather than paging back to look for it.
        if (error === undefined) setShown((p) => ({ id, n: (p?.n ?? 0) + 1 }));
      });
    }
  }, [layer, key, toEnd]);
  const panel = usePanelHandle();
  useGoTo(project, useCallback((id: string, reply?: ReplyTarget) => {
    if (panel?.shown && onPhone()) panel.toggle();
    if (reply) setReplyTo(reply);
    goTo(id, false);
  }, [goTo, panel]));
  // Back where the reader was before a reload or an update's restart (keptPlace.ts), once the chat is read: the same
  // line at the top, read around it when it is far back. A link to a message opens there instead.
  const placeTaken = useRef(false);
  // The live chat, not hub-cache.json's newest page shown while the hub connects: a place far back reads around it.
  const viewRead = view !== undefined && !view.held;
  useEffect(() => {
    if (!active || !viewRead || placeTaken.current) return;
    placeTaken.current = true;
    const storage = pageStorage();
    const kept = storage === undefined ? undefined : takePlace(storage, key, Date.now());
    if (kept === undefined || message !== undefined) return;
    void layer.chat.jump(key, kept.id).then((error) => {
      // Gone or out of reach: the chat stays at its end.
      if (error === undefined) setShown((p) => (p === undefined ? { id: kept.id, n: 1, top: kept.top } : p));
    });
  }, [active, viewRead, layer, key, message]);
  const windowActions = useMemo(() => ({ onLoadNewer: () => layer.chat.pageWindow(key, false), onLatest: toEnd }), [layer, key, toEnd]);
  const openPins = () => {
    const only = pins.length === 1 ? pins[0] : undefined;
    if (only !== undefined) goTo(only.messageId, false);
    else navigate(panelRoute(project, listView("pinned")));
  };
  // The island's room at the conversation's end: from its band's top to the screen's bottom, and a gap over it. The
  // band counts as tall whether anything floats in it or not, so only the pill growing with its words changes it: at
  // the end, the last message rides up with it (ChatList); scrolled up, nothing moves. The list's own box never
  // resizes. The pill's height and the room go on the stage as --island-h and --island-inset, for CSS by the island.
  const screenRef = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const island = useRef<HTMLDivElement>(null);
  const [inset, setInset] = useState<number | undefined>(() => lastIsland?.room);
  const [latestSlot, setLatestSlot] = useState<HTMLSpanElement | null>(null);
  const missing = data.missing;
  useLayoutEffect(() => {
    const st = stage.current;
    const el = island.current;
    if (st === null || el === null) return;
    let lastPillH = lastIsland?.pillH ?? -1;
    let lastRoom = lastIsland?.room ?? -1;
    if (lastIsland !== undefined) {
      st.style.setProperty("--island-h", `${String(lastIsland.pillH)}px`);
      st.style.setProperty("--island-inset", `${String(lastIsland.room)}px`);
    }
    const measure = () => {
      const pill = el.lastElementChild;
      if (!(pill instanceof HTMLElement)) return;
      const pillH = pill.offsetHeight;
      const stageH = st.clientHeight;
      if (pillH <= 0 || stageH <= 0) return;
      // The band's own height, not as tall as it is now: the island's card opens upward over the conversation.
      const band = parseFloat(getComputedStyle(st).getPropertyValue("--island-band-h")) || 0;
      const room = stageH - (el.offsetTop + pill.offsetTop) + band + ISLAND_CLEAR;
      if (pillH === lastPillH && room === lastRoom) return;
      lastPillH = pillH;
      lastRoom = room;
      st.style.setProperty("--island-h", `${String(pillH)}px`);
      st.style.setProperty("--island-inset", `${String(room)}px`);
      if (pillH > 0 && room > 0) lastIsland = { pillH, room };
      setInset(room);
    };
    if (lastIsland === undefined || typeof ResizeObserver !== "function") measure();
    if (typeof ResizeObserver !== "function") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    ro.observe(st);
    return () => ro.disconnect();
  }, [missing]);
  const targets = waiting?.targets;
  const mark = useMemo(() => (shown?.at === undefined ? undefined : { ...shown, at: shown.at }), [shown]);
  // Which of the places it waits on Show went to last; -1 before the first press, or once that one is answered.
  const showing = mark === undefined || targets === undefined ? -1 : targets.findIndex((t) => t.id === mark.id && t.part === mark.part);
  const showNext = () => {
    const next = targets?.[(showing + 1) % targets.length];
    if (next === undefined) return;
    const at = Date.now();
    setShown((p) => ({ id: next.id, part: next.part, n: (p?.n ?? 0) + 1, at }));
  };
  // What there is to look at: the hub's waiting nudges, less what this chat cleared since (until the hub says so too),
  // and those a day old, read as the minute turns.
  const nudges = useData((d) => d.chatStates[key]?.nudges);
  const [cleared, setCleared] = useState<ReadonlySet<string>>(() => new Set());
  // Asked of the hub once each: a message in view says it is seen on every observer step until it re-renders.
  const asked = useRef(new Set<string>());
  const minute = useNow(active && nudges !== undefined, 60_000);
  const read = useMemo(() => lookingAt(nudges, items, cleared, minute), [nudges, items, cleared, minute]);
  // The same list while it says the same: a streamed word changes `items`, and a new list would make new bubble
  // actions and draw every bubble again, on every word.
  const [looks, setLooks] = useState(read);
  if (looks !== read && !sameLooks(looks, read)) setLooks(read);
  const lookAt = useMemo(() => new Set(looks.map((l) => l.id)), [looks]);
  // By the flag's key, not its message: one the lead flags again after you saw it shows again.
  const clear = useCallback(
    (look: LookAt, dismissed: boolean) => {
      const key = look.key;
      if (asked.current.has(key)) return;
      asked.current.add(key);
      setCleared((c) => new Set(c).add(key));
      void layer.call("chat_nudge_clear", { projectRef: project, messageId: look.id, ...(dismissed ? { dismissed } : {}) }).then((out) => {
        // Still waiting on the hub: it shows again.
        if (out.ok) return;
        asked.current.delete(key);
        setCleared((c) => {
          const left = new Set(c);
          left.delete(key);
          return left;
        });
      });
    },
    [layer, project],
  );
  const activeRef = useRef(active);
  useLayoutEffect(() => {
    activeRef.current = active;
  });
  const seen = useCallback(
    (id: string) => {
      if (!activeRef.current) return;
      const look = looks.find((l) => l.id === id);
      if (look !== undefined) clear(look, false);
    },
    [looks, clear],
  );
  // Show goes to the oldest and marks it; going there is seeing it.
  const showLook = () => {
    const next = looks[0];
    if (next === undefined) return;
    const at = Date.now();
    setShown((p) => ({ id: next.id, part: next.part, n: (p?.n ?? 0) + 1, at }));
    clear(next, false);
  };
  const dismissLook = () => {
    const next = looks[0];
    if (next !== undefined) clear(next, true);
  };
  // Hidden pooled chats stay in the viewport geometry with visibility: hidden, which still triggers
  // IntersectionObserver: suppress lookAt while inactive (and seen already guards on activeRef.current) so unread
  // nudges are never dismissed off-screen AND warm bot switches keep BubbleActionsContext referentially stable when
  // there are no unread nudges (avoiding re-rendering every mounted bubble in both chats).
  const activeLookAt = active && looks.length > 0 ? lookAt : EMPTY_LOOKS;
  const actions = useMemo(
    (): BubbleActions => ({
      project,
      simple,
      closed: putAway,
      me,
      send: (text, replyTo) => {
        onSent();
        void layer.chat.send(key, { text, replyTo });
      },
      reply: setReplyTo,
      show: (id) => setShown((p) => ({ id, n: (p?.n ?? 0) + 1 })),
      shown: mark,
      lookAt: activeLookAt,
      seen,
      pins: pinActions,
      inbox: inboxOn ? {} : undefined,
    }),
    [project, simple, putAway, me, onSent, layer, key, mark, activeLookAt, seen, pinActions, inboxOn],
  );

  const findOn = findPins && view !== undefined && !data.missing;
  // Its settings left the top bar for the panel's tab row; ⌘K reaches them from anywhere in the chat too.
  const settingsShown = summary !== undefined && !data.missing;
  const openFind = useCallback(() => setFinding((n) => n + 1), []);
  // A red main: the island's dot, its reason in the island's card. The train keeps merging, so it is no block.
  const warning = view?.held === true ? undefined : data.warning;
  const notice = !data.missing && view?.held === true && !view.offline && data.loadError !== undefined;
  const under = !data.missing && rows !== undefined && !empty && !notice;

  const screenState = data.missing
    ? "chat.missing"
    : view !== undefined
      ? "chat"
      : data.loadError !== undefined
        ? "chat.error"
        : offline
          ? "chat.offline"
          : "chat.loading";
  // Sync data-screen inside layout effect so hidden cached chats never match [data-screen="chat"] queries.
  useLayoutEffect(() => {
    const el = screenRef.current;
    if (el === null || !active) return;
    el.setAttribute("data-screen", screenState);
    return () => {
      el.removeAttribute("data-screen");
    };
  }, [screenState, active]);

  return (
    <div
      ref={screenRef}
      className={s.screen}
      // The conversation scrolls on under the top row's glass and leaves its room itself; anything else starts below.
      data-under={under || undefined}
    >
      {active ? <ChatCommands settingsShown={settingsShown} findOn={findOn} projectKey={key} onFind={openFind} /> : null}
      {active ? (
        <FrameTitle
          // A removed bot, or one whose name isn't known yet (offline, before the chat loads), has nothing to show: no
          // empty pill in the top row.
          glass={!data.missing && (title !== "" || summary !== undefined)}
          title={(inbox?.title ?? title) || undefined}
          before={
            inboxOn ? (
              <Suspense fallback={null}>
                <InboxTray project={project} items={items} />
              </Suspense>
            ) : undefined
          }
          lead={
            inbox !== undefined ? (
              <ChevronLeft size={16} className={s.back} aria-hidden />
            ) : summary === undefined || data.missing ? undefined : (
              <ProjectAvatar project={summary} size={20} own={bot} />
            )
          }
          menu={{
            disabled: !stoppable,
            items: () => (
              <ContextMenuItem icon={<Square />} onSelect={stopLead}>
                {`Stop ${title || "the bot"}${simple ? "" : " and its agents"}`}
              </ContextMenuItem>
            ),
          }}
          press={
            inbox !== undefined
              ? { onPress: () => inbox.inbox.close(), pressed: false, label: `${inbox.title ?? title}: back to the chat`, tip: "Back to the chat", opens: "inbox", back: true }
              : summary === undefined || data.missing || panel === null
              ? undefined
              : {
                  onPress: panel.toggle,
                  pressed: panel.shown,
                  label: `${title}: ${panel.shown ? "hide" : "show"} ${simple ? "tasks and reminders" : "its agents, PRs and checklist"}`,
                  tip: `${panel.shown ? "Hide" : "Show"} ${simple ? "tasks and reminders" : "agents, PRs and checklist"} · ${display("panel.toggle", window.fleetd.platform)}${stoppable && !simple ? ` · Right-click to stop ${title || "the bot"}` : ""}`,
                  opens: "panel",
                  controls: "project-panel",
                  page: projectPanel,
                }
          }
        >
          {/* In the top row, which floats over the conversation: search at its end, the newest pin under the pill. */}
          {finding > 0 ? (
            <Suspense fallback={null}>
              <Find focus={finding} project={project} bot={title} who={who} names={names} onJump={(id) => goTo(id, true)} onClose={closeFind} />
            </Suspense>
          ) : findPins && !data.missing ? (
            <PinCapsule pins={pins} onOpen={openPins} />
          ) : null}
        </FrameTitle>
      ) : null}
      {notice ? (
        // Connected, but this chat's newest page couldn't be read: it stays marked as last known, with why.
        <div className={s.notice} role="alert">
          <Text size="sm" tone="danger">
            Couldn’t load the newest messages.
          </Text>
          <IdChip label="Details" id={data.loadError.message} kind="error" size="xs" tone="quiet" />
          <Button variant="secondary" onClick={data.retry}>
            Retry
          </Button>
        </div>
      ) : null}
      <div ref={stage} className={s.stage} data-inbox={inbox !== undefined || undefined}>
        {(data.missing && rows === undefined) || (putAway && empty) ? (
          <div className={s.loading} />
        ) : rows === undefined && data.loadError !== undefined ? (
          <div className={s.loading} role="alert">
            <Text tone="quiet">Couldn’t load the conversation.</Text>
            <IdChip label="Details" id={data.loadError.message} kind="error" size="xs" tone="quiet" />
            <Button variant="secondary" onClick={data.retry}>
              Retry
            </Button>
          </div>
        ) : empty ? (
          <Suspense fallback={<div className={s.loading} />}>
            <EmptyChat project={project} title={title} pictured={summary} connect={!held && connect} reading={data.leadWorking === true} />
          </Suspense>
        ) : rows === undefined && offline ? (
          <div className={s.loading} role="status">
            <Text tone="quiet">Offline. The conversation shows once you’re connected.</Text>
          </div>
        ) : rows === undefined ? (
          <div className={s.loading}>
            <Text tone="quiet">{view === undefined && data.title !== undefined ? "Loading the conversation…" : "Loading…"}</Text>
          </div>
        ) : (
          <BubbleActionsContext.Provider value={actions}>
            <ChatList
              rows={rows}
              project={project}
              under={under}
              onLoadOlder={loadOlder}
              openAt={openAt}
              openSeq={shown?.n}
              openPart={shown?.part}
              openTop={shown?.top}
              visitSeq={visitSeq}
              starters={starters}
              sent={sent}
              replied={replied}
              entering={arrived?.entering}
              inset={inset}
              latestSlot={latestSlot}
              window={windowed ? windowActions : undefined}
              placeRef={place}
              active={active}
            />
          </BubbleActionsContext.Provider>
        )}
        {inbox !== undefined && input !== undefined ? (
          <Suspense fallback={null}>
            <InboxItem view={inbox} input={input} actions={actions} active={active} />
          </Suspense>
        ) : null}
        <div className={s.fade} aria-hidden />
        {data.missing ? (
          // Listed while open and gone since (the shell sends a bot its hub never listed home instead): what was read
          // stays to be read, and the message field's place says who deleted it.
          <div ref={island} className={s.island} data-floats="" data-glide="stretch">
            <PutAway words={deletedWords(deletedBy, me)} action="Back to bots" onAction={() => navigate({ id: "home" }, { replace: true })} />
          </div>
        ) : (
          // The island: the band, where the island and what needs you float, over the pill. Drawn over the
          // conversation by design (data-floats, for the QA checks).
          <div ref={island} className={s.island} data-floats="" data-glide="stretch">
            <div className={s.band} data-band="">
              {active ? (
                <Boundary part="the status bar">
                  {simple ? <SimpleIsland project={project} /> : <Island project={project} warning={warning} />}
                </Boundary>
              ) : null}
              {active && screensLive > 0 ? (
                <Boundary part="the live screens">
                  <Suspense fallback={null}>
                    <ScreensPill project={project} />
                  </Suspense>
                </Boundary>
              ) : null}
              {active ? <LeadHeard key={key} items={view?.items} live={live} /> : null}
              <span className={s.say} data-say="">
                {view?.held === true && !(view.offline && starting) ? <StatusChip tone="quiet">{heldLabel(view.offline, asOf, cloud)}</StatusChip> : null}
                {active ? (
                  <AttentionLine
                    waiting={inboxOn || (simple && panel?.shown && barWaiting?.question) ? undefined : barWaiting}
                    // As the held chip says: a held chat doesn't say what the project is now.
                    blocked={view?.held === true || putAway || askedModel ? undefined : data.blocked}
                    which={showing >= 0 && targets !== undefined && targets.length > 1 ? `${String(showing + 1)} of ${String(targets.length)}` : undefined}
                    resume={view?.held === true ? undefined : data.usagePausedOn}
                    onOpenMachine={view?.held === true ? undefined : openMachine}
                    connect={view?.held !== true && !putAway && connect}
                    onBilling={view?.held === true ? undefined : fixes.onBilling}
                    onModels={view?.held === true ? undefined : fixes.onModels}
                    onAddMachine={view?.held === true ? undefined : fixes.onAddMachine}
                    onShow={showNext}
                    looks={looks}
                    onLook={showLook}
                    onDismiss={dismissLook}
                    onHide={question === undefined ? undefined : () => hideWait(hubKey(hub, key), question, lastSeq)}
                  />
                ) : null}
              </span>
              {/* Latest ↓, while scrolled up: at the band's end, the strip giving way to it. */}
              <span ref={setLatestSlot} className={s.latestSlot} />
            </div>
            {summary !== undefined && isArchived(summary) ? (
              <PutAway words={archivedWords(summary, me)} action="Bring back" onAction={() => void import("../projects/actions").then((m) => m.archiveProject(layerOf, { ...project, title }, false))} />
            ) : (
              <ChatComposer
                project={project}
                autoFocus
                recall={inbox === undefined ? recall?.text : undefined}
                recallChips={recall?.chips}
                onSent={onSent}
                replyTo={inbox === undefined ? replyTo : undefined}
                aim={inbox?.aim}
                onCancelReply={cancelReply}
                active={active}
              />
            )}
          </div>
        )}
      </div>
    </div>
  );
});

/** In the message field's place on a bot nobody can write to: who archived or deleted it, and the one way on. */
function PutAway({ words, action, onAction }: { words: string; action: string; onAction: () => void }) {
  return (
    <div className={c.away} role="status" data-put-away="">
      <Text tone="quiet">{words}</Text>
      <Button variant="secondary" onClick={onAction}>
        {action}
      </Button>
    </div>
  );
}

/**
 * The lead's replies for a screen reader: each one, once written, said politely as "Lead: its first words" (heard.ts).
 * The conversation itself isn't a live region, so opening a chat or loading older pages says nothing.
 */
function LeadHeard({ items, live }: { items: readonly ChatItem[] | undefined; live: boolean }) {
  const [heard, setHeard] = useState<Heard>();
  const next = nextHeard(heard, items, live);
  if (next !== heard) setHeard(next);
  return (
    <span role="status" aria-live="polite" className={s.srOnly} data-heard="">
      {next.words}
    </span>
  );
}
