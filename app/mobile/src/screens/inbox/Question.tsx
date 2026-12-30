// One thing that waits for you, on its own page: the few messages before it, then its card over the field, with the
// bot's answers and Dismiss; your own words go from the field. An answer stands in the card with Undo, and a moment on
// the next one that waits takes the page's place; after the last, the chat is back. What you started writing stays with
// its question, and nothing opens over it. Words that ask something back go to the bot as a message, and the question
// stays open, the talk about it following here.
import { StackActions, useIsFocused } from "@react-navigation/native";
import type { NativeStackScreenProps } from "@react-navigation/native-stack";
import { LinearGradient } from "expo-linear-gradient";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Alert, FlatList, Keyboard, Platform, StyleSheet, Text, View } from "react-native";
import { KeyboardChatScrollView, useReanimatedKeyboardAnimation } from "react-native-keyboard-controller";
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import { bubble as metrics } from "../../bubble";
import { partBubbles, replyOf, selectThread, type ThreadRow } from "../../chatView";
import { asksBack, chatItems, emptyChat, INBOX_ARM_MS, INBOX_LAST_MS, INBOX_NEXT_MS, inboxNext, mineOf, type AttachmentRef, type ChatItem, type InboxItem } from "../../desktop";
import { initialComposerHeight } from "../../drawer";
import type { DraftReply } from "../../drafts";
import { draftOf } from "../../draftsStore";
import { useHubMeta, useHubSelect, type RootParams } from "../../hubContext";
import { asBack, backOf, beforeOf, inboxDay, inboxFailed, inboxOf, inboxRows, inboxWaits, type InboxEntry } from "../../inbox";
import type { DraftMention } from "../../mentions";
import { shiftSpans, type DraftChip } from "../../modelChips";
import { spokenText } from "../../spoken";
import { space, type as textStyle, useTheme } from "../../theme";
import { announce } from "../../ui/announce";
import { Composer, type PendingFiles } from "../../ui/Composer";
import { EdgeEffect } from "../../ui/EdgeEffect";
import { BOTTOM_EDGE_TAIL, bottomEdgeFade } from "../../ui/edgeFade";
import { KeyboardDock } from "../../ui/KeyboardDock";
import { ArtifactLinks } from "../../ui/Markdown";
import { ImageViewer, type OpenedImage } from "../../ui/Media";
import { dur, ease, rise, useReduceMotion } from "../../ui/motion";
import { useBeside } from "../../ui/pane";
import { RevealArea } from "../../ui/Reveal";
import { mimeOf, upload } from "../../upload";
import { linkTarget } from "../artifacts/model";
import { infoOpeners, RowView, SelectText, type ThreadActions } from "../Chat";
import { AskCard, type AskLook } from "./AskCard";
import { answerOf, answersIn, askDraft, askKey, InboxChat, splitAsk, type InboxThread } from "./chat";
import { PageBar, usePage } from "./Page";
import { useNow } from "../time";
import { intoField, takeBack } from "./takeBack";

export function InboxQuestion({ navigation, route }: NativeStackScreenProps<RootParams, "InboxQuestion">) {
  const t = useTheme();
  const reduce = useReduceMotion();
  const { session } = useHubMeta();
  const { key, id } = route.params;
  const focused = useIsFocused();
  const wide = useBeside()?.wide === true;
  const leave = useCallback(() => {
    // A phone pushed this over the list. A wide window opened it straight over the chat.
    const routes = navigation.getState().routes;
    if (routes.at(-1)?.key === route.key) navigation.dispatch(StackActions.pop(routes.at(-2)?.name === "Inbox" ? 2 : 1));
  }, [navigation, route.key]);
  const on = useHubSelect((s) => s.inbox?.on === true) === true;
  const entries = useHubSelect((s) => inboxOf(s.inbox, key)) ?? NONE;
  const bot = useHubSelect((s) => s.projects?.[key]);
  const me = useHubSelect((s) => s.me);
  const kept = useHubSelect((s) => s.inbox?.bots[key]?.before[id]);
  const chat = useHubSelect((s) => s.chats[key]) ?? emptyChat;
  const sends = useHubSelect((s) => s.sends[key]);

  // Taken back by the bot, or answered on another device, while it's here: it stays as it last was, closed.
  const now = entries.find((e) => e.id === id);
  const last = useRef<InboxEntry>(undefined);
  if (now !== undefined) last.current = now;
  const entry = now ?? (last.current?.id === id ? last.current : undefined);
  const item = entry?.item;
  const waits = now !== undefined && inboxWaits(now);
  const title = item?.job?.title ?? bot?.title ?? "Chat";
  const page = usePage(navigation, title);

  // Its files still going up: the card says the answer already, and it goes with them.
  const [uploading, setUploading] = useState<{ readonly id: string; readonly text: string; readonly files: number }>();
  const replies = useMemo(() => answersIn(chat.messages.length === 0 ? [] : chatItems(chat, [])), [chat]);
  const reply = item?.messageId === undefined ? undefined : replies.get(askKey(item.messageId, item.part ?? 0));
  const look = entry === undefined || item === undefined ? undefined : lookOf(entry, now !== undefined, uploading?.id === id ? uploading : undefined, reply === undefined ? undefined : answerOf(reply, me));

  // The messages before it stay as they were read; under them, what you asked back and what the bot said to it.
  // They begin after the last other question that waits: that one is about something else, and has its own page.
  const others = useRef<{ readonly id: string; readonly asked: ReadonlySet<string | undefined> }>(undefined);
  if (others.current?.id !== id && item !== undefined) others.current = { id, asked: new Set(entries.flatMap((e) => (e.id === id || e.item.messageId === item.messageId ? [] : [e.item.messageId]))) };
  const read = useMemo(() => kept ?? (item === undefined ? [] : ((item.messageId === undefined ? undefined : beforeOf(chat.messages, item.messageId)) ?? (item.message === undefined ? [] : [item.message]))), [kept, item, chat.messages]);
  const before = useMemo(() => read.slice(read.findLastIndex((m) => others.current?.asked.has(m.messageId) === true) + 1), [read, id]);
  const items = useMemo(() => (item === undefined ? [] : itemsOf(item, before, chatItems({ ...emptyChat, messages: chat.messages }, mineOf(sends, me)))), [item, before, chat.messages, sends, me]);
  const thread = useMemo(() => selectThread(undefined, undefined, me, [], false), [me, id]);
  const clock = useNow();
  const newestFirst = useMemo(() => {
    const today = new Date(clock.nowMs);
    return thread(items).newestFirst.filter((row) => row.t !== "time" || inboxDay(row.at, today) !== undefined);
  }, [thread, items, clock.nowMs]);
  const known = useMemo((): InboxThread => ({ replies, entries: NO_ENTRIES, page: item === undefined || item.kind === "card" || item.messageId === undefined ? { messageId: "", part: 0 } : { messageId: item.messageId, part: item.part ?? 0 } }), [replies, item?.kind, item?.messageId, item?.part]);

  // ——— Moving on ———
  const list = useRef<FlatList<ThreadRow>>(null);
  const seen = useSharedValue(1);
  const shown = useRef(id);
  /** When this question took another's place: a tap meant for that one isn't this one's. */
  const armedAt = useRef(0);
  const lift = Math.max(page.bottomInset - space.sm, 0);
  const keyboard = useReanimatedKeyboardAnimation();
  const toNewest = (animated: boolean) => list.current?.scrollToOffset({ offset: Platform.OS === "android" ? 0 : -Math.max(0, -keyboard.height.value - lift), animated });
  const swap = useAnimatedStyle(() => ({ opacity: seen.value, transform: [{ translateY: reduce ? 0 : (1 - seen.value) * rise.row }] }), [reduce]);
  useLayoutEffect(() => {
    if (shown.current === id) return;
    shown.current = id;
    armedAt.current = Date.now() + INBOX_ARM_MS;
    toNewest(false);
    seen.value = withTiming(1, { duration: dur.swap, easing: ease.out });
    if (item !== undefined) announce(`${title}. ${spokenText(item.text)}`);
  }, [id]);

  const latest = useRef({ entries, focused, id });
  latest.current = { entries, focused, id };
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const moveOn = useCallback(() => {
    clearTimeout(timer.current);
    const from = latest.current.id;
    // Not over what you started writing, nor once you went elsewhere.
    const stays = () => !latest.current.focused || latest.current.id !== from || draftOf(askDraft(key, from)).text.trim() !== "" || draftOf(askDraft(key, from)).files.length > 0;
    const next = () => {
      const to = inboxNext(inboxRows(latest.current.entries), from);
      if (to === undefined) return false;
      seen.value = 0;
      navigation.setParams({ id: to.id });
      return true;
    };
    timer.current = setTimeout(() => {
      if (stays() || next()) return;
      timer.current = setTimeout(() => {
        if (!stays() && !next()) leave();
      }, INBOX_LAST_MS - INBOX_NEXT_MS);
    }, INBOX_NEXT_MS);
  }, [key, navigation, seen, leave]);

  // A card (a sign-in, an approval) and a screen are answered in their own way: gone from the list, it was.
  const waited = useRef<string>(undefined);
  useEffect(() => {
    if (waits) {
      waited.current = id;
      clearTimeout(timer.current);
    } else if (waited.current === id) {
      waited.current = undefined;
      moveOn();
    }
  }, [waits, id, moveOn]);
  // Switched off on another device: the chat, as it is without it. One that never was here, the same.
  useEffect(() => {
    if (focused && (!on || item === undefined)) leave();
  }, [on, focused, item === undefined, leave]);
  useEffect(() => {
    if (!focused) Keyboard.dismiss();
  }, [focused]);

  const answer = (what: Parameters<typeof session.inbox.answer>[2]) => {
    if (!session.inbox.answer(key, id, what)) {
      Alert.alert("This question is no longer waiting", "Your reply hasn’t been sent.");
      return false;
    }
    moveOn();
  };
  const tapped = (run: () => void) => () => {
    if (Date.now() >= armedAt.current) run();
  };
  const undo = () => {
    if (now === undefined) return;
    clearTimeout(timer.current);
    takeBack(session, key, now);
  };

  const send = (text: string, files: readonly AttachmentRef[], _reply: DraftReply | undefined, pending?: PendingFiles, _mentions?: readonly DraftMention[], chips?: readonly DraftChip[]) => {
    if (item === undefined || uploading?.id === id) return false;
    // A second device can answer while the person types. Never turn that draft into a duplicate chat message.
    if (item.kind === "question" && !asksBack(text)) {
      if (pending === undefined) return answer({ text, attachments: files });
      setUploading({ id, text, files: pending.count });
      void pending.files.then((all) => {
        setUploading((u) => (u?.id === id ? undefined : u));
        // One that failed: the composer has put the words back in the field.
        if (all === undefined || all === "left") return;
        if (!session.inbox.answer(key, id, { text, attachments: all })) {
          intoField(key, id, text, all);
          Alert.alert("This question is no longer waiting", "Your reply hasn’t been sent.");
          return;
        }
        if (latest.current.id === id) moveOn();
      });
      return;
    }
    const words = asBack(item.text, text).trimEnd();
    const extra = { followPrefix: followPrefix(item), attachments: files, ...(chips?.length ? { chips: shiftSpans(chips, words.length - text.trimEnd().length) } : {}) };
    if (pending === undefined) session.send(key, words, extra);
    else {
      const held = session.hold(key, words, extra);
      void pending.files.then((all) => (all === undefined ? session.discard(key, held) : all === "left" ? session.cut(key, held) : session.release(key, held, all)));
    }
    toNewest(!reduce);
  };
  const sending = useRef(send);
  sending.current = send;
  const onSend = useCallback((...what: Parameters<typeof send>) => sending.current(...what), []);
  const onUpload = useCallback(
    (bytes: Uint8Array, name: string, mime: NonNullable<ReturnType<typeof mimeOf>>, progress: (done: number) => void) => upload((tool, input, timeoutMs) => session.call(tool, input, timeoutMs), bytes, name, mime, progress, undefined, session.state.me),
    [session],
  );
  const ended = useCallback(() => session.state.hub.phase === "refused", [session]);

  const [selecting, setSelecting] = useState<string | null>(null);
  const [image, setImage] = useState<OpenedImage | null>(null);
  const actions = useMemo((): ThreadActions => {
    const openBot: ThreadActions["openBot"] = (to, messageId) => navigation.navigate("Chat", { key: to, ...(messageId === undefined ? {} : { messageId, tap: Date.now() }) });
    return {
      closed: true,
      reply: nothing,
      selectText: setSelecting,
      openImage: setImage,
      jumpTo: nothing,
      whoWrote: (messageId) => (session.state.chats[key]?.messages.find((m) => m.messageId === messageId)?.author === "human" ? "You" : (session.state.projects?.[key]?.title ?? "")),
      answer: nothing,
      ...infoOpeners(navigation, () => key),
      dismiss: undefined,
      pin: undefined,
      openBot,
      openMention: (m) => {
        if (m.kind === "bot" && m.chatKey !== undefined) openBot(m.chatKey);
      },
    };
  }, [navigation, session, key]);
  /** A card that asks to connect something is answered in its own bubble. */
  const cardActions = useMemo((): ThreadActions => ({ ...actions, closed: false }), [actions]);
  const renderRow = useCallback(
    ({ item: row }: { item: ThreadRow }) => (
      <RowView
        row={row}
        chatKey={key}
        title={bot?.title ?? "Chat"}
        project={bot}
        simple={bot?.simpleMode === true}
        me={me}
        canAnswer={undefined}
        asks={undefined}
        actions={item?.kind === "card" && row.t === "item" && row.item.message?.messageId === item.messageId ? cardActions : actions}
        lit={false}
        pinned={false}
        enter={undefined}
        reduce={reduce}
        onLayout={undefined}
        mark={undefined}
      />
    ),
    [key, bot, me, actions, cardActions, item?.kind, item?.messageId, reduce],
  );
  const openLink = useCallback(
    (url: string) => {
      const to = linkTarget(url, key, session.getState().projects);
      if (to !== undefined) actions.openArtifact(to.name, to.version, to.key);
      return to !== undefined;
    },
    [actions, key, session],
  );

  const [composerHeight, setComposerHeight] = useState(() => initialComposerHeight(page.bottomInset));
  const bottomFade = useMemo(() => bottomEdgeFade(t.thread, composerHeight), [t.thread, composerHeight]);
  const renderScroll = useCallback((props: Parameters<typeof KeyboardChatScrollView>[0]) => <KeyboardChatScrollView {...props} inverted offset={lift} />, [lift]);
  // A connect card has its own Dismiss in its bubble.
  const ownDismiss = item?.message?.parts?.some((p) => p.block?.kind === "ask" && p.block.connect !== undefined) === true;
  const card =
    look === undefined || item === undefined ? null : item.kind === "card" ? (
      ownDismiss && look.state === "waiting" ? null : (
        <AskCard page bare look={{ ...look, question: "" }} onDismiss={waits ? tapped(() => answer({ dismiss: true })) : undefined} onUndo={now?.undoId === undefined ? undefined : undo} />
      )
    ) : (
      <AskCard
        key={id}
        page
        look={look}
        onAnswer={waits && item.kind === "question" ? (o) => tapped(() => answer({ text: o }))() : undefined}
        act={waits && item.sessionId !== undefined ? { label: "Take over", run: tapped(() => navigation.navigate("Screen", { key, sessionId: item.sessionId! })) } : undefined}
        onDismiss={waits ? tapped(() => answer({ dismiss: true })) : undefined}
        onUndo={now?.undoId === undefined ? undefined : undo}
      />
    );
  return (
    <View style={[styles.fill, { backgroundColor: t.thread }]}>
      <View style={[styles.fill, { marginLeft: page.left, marginRight: page.right }]}>
        <RevealArea margin={metrics.margin}>
          <ArtifactLinks.Provider value={openLink}>
            <InboxChat.Provider value={known}>
              <Animated.View style={[styles.fill, swap]}>
                <FlatList
                  ref={list}
                  inverted
                  renderScrollComponent={renderScroll}
                  data={newestFirst}
                  keyExtractor={rowId}
                  renderItem={renderRow}
                  initialNumToRender={10}
                  contentContainerStyle={styles.list}
                  contentInsetAdjustmentBehavior="never"
                  automaticallyAdjustKeyboardInsets={false}
                  keyboardDismissMode="interactive"
                  keyboardShouldPersistTaps="handled"
                  scrollsToTop={false}
                  scrollIndicatorInsets={{ top: composerHeight, bottom: page.top }}
                  ListHeaderComponent={
                    <View style={{ paddingBottom: composerHeight + space.sm }}>
                      <View style={styles.card}>
                        {item?.job !== undefined && title.length > 22 ? <Text style={[textStyle.headline, { color: t.label, marginBottom: space.sm }]}>{title}</Text> : null}
                        {card}
                      </View>
                    </View>
                  }
                  ListFooterComponent={<View style={{ height: page.top + space.sm }} />}
                />
              </Animated.View>
            </InboxChat.Provider>
          </ArtifactLinks.Provider>
        </RevealArea>
        <PageBar title={title} page={page} onBack={wide ? undefined : () => navigation.goBack()} />
        <KeyboardDock lift={lift} style={styles.dock} pointerEvents="box-none">
          <EdgeEffect
            side="bottom"
            tail={BOTTOM_EDGE_TAIL}
            bleedLeft={page.left}
            bleedRight={page.right}
            fallback={<LinearGradient pointerEvents="none" colors={bottomFade.colors} locations={bottomFade.locations} style={[styles.bottomFade, { height: bottomFade.height }]} />}
          >
            <Composer fillInput chatKey={askDraft(key, id)} placeholder="Reply" onSend={onSend} upload={onUpload} ended={ended} bottomInset={page.bottomInset} onHeight={setComposerHeight} />
          </EdgeEffect>
        </KeyboardDock>
      </View>
      <SelectText text={selecting} onClose={() => setSelecting(null)} />
      <ImageViewer image={image} onClose={() => setImage(null)} />
    </View>
  );
}

const NONE: readonly InboxEntry[] = [];
const NO_ENTRIES: InboxThread["entries"] = new Map();
const nothing = (): void => undefined;
const rowId = (r: ThreadRow): string => r.id;

/** The card's words now: as the inbox has it, or, gone from it, closed, with the answer another device gave. */
const lookOf = (e: InboxEntry, there: boolean, uploading: { readonly text: string; readonly files: number } | undefined, reply: AskLook["answer"]): AskLook => {
  const asks = { question: e.item.text, options: e.item.options ?? [], failed: inboxFailed(e) };
  if (uploading !== undefined) return { ...asks, state: "answered", answer: uploading };
  if (there) return { ...asks, state: e.state, answer: e.answer, dismissed: e.dismissed };
  return { ...asks, state: reply === undefined ? "closed" : "answered", answer: reply };
};

/** The same marker as desktop, so matching words alone never join two different questions. */
const followPrefix = (item: InboxItem): string => `follow-${item.messageId ?? item.id}.${String(item.part ?? 0)}-`;

/** The page's messages: those before the question, the asking one without the words its card says, and what was asked back since. */
const itemsOf = (item: InboxItem, before: NonNullable<Parameters<typeof backOf>[0]>, all: readonly ChatItem[]): readonly ChatItem[] => {
  const asking = before.find((m) => m.messageId === item.messageId);
  const alone =
    asking !== undefined &&
    item.kind !== "card" &&
    (asking.attachments?.length ?? 0) === 0 &&
    partBubbles({ text: asking.text, message: asking }).every(({ bubble, part }) => part === (item.part ?? 0) && (bubble.kind === "ask" || (bubble.kind === "text" && splitAsk(bubble.text, item.text).rest === "")));
  const up = chatItems({ ...emptyChat, messages: alone ? before.slice(0, -1) : before }, []);
  const prefix = followPrefix(item);
  const since = asking?.seq ?? 0;
  const back = new Set(backOf(all.flatMap((i) => (i.message !== undefined && i.message.seq > since ? [i.message] : [])), item.text, prefix));
  const after = all.filter((i) => (i.message === undefined ? i.clientRequestId?.startsWith(prefix) : back.has(i.message)));
  // The question stands in the card above them: no quote of it in each.
  return [...up, ...after.map((i) => (i.author === "human" && i.clientRequestId?.startsWith(prefix) ? { ...i, text: replyOf(i.text)?.body ?? "", chips: undefined } : i))];
};

const styles = StyleSheet.create({
  fill: { flex: 1 },
  list: { paddingHorizontal: metrics.margin, flexGrow: 1 },
  card: { paddingTop: space.sm },
  dock: { position: "absolute", top: 0, left: 0, right: 0, bottom: 0, justifyContent: "flex-end" },
  bottomFade: { position: "absolute", bottom: 0, left: 0, right: 0 },
});
