// The lead chat as a virtualized list: only the rows on screen render, each measured to its wrapped height. It
// opens at the newest message and stays there as rows measure and new ones stream in, until the reader scrolls
// (the follow rule is T3 Code's: apps/web MessagesTimeline.logic.ts). Scrolling to the top loads older pages; the
// list keeps its place while they arrive above. Scrolled up, a button counts what arrived below and goes back to it.
import type { Virtualizer } from "@tanstack/react-virtual";
import { memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { afterShown, Button, cx, holdScroll, preloadable, preloadWhenIdle, Text, VirtualList } from "../../ui";
import { onWeb } from "../../src/web";
import { useData } from "../../src/data/react";
import { projectKey } from "../../src/data/store";
import type { ChatItem } from "../../src/data/chat";

import { shortClock } from "./format";
import { isMineRow, latestLabel, newestKey, rowItems, type Arrival, type Row, type TopState } from "./model";
import { replied as answeredIn } from "../../../shared/wake";
import { useWakeHold } from "../../../shared/wakeHold";
import { useChatWake } from "./wake";
import { WakeRow } from "./WakeRow";
import { MessageView, useEnter } from "./Bubble";
import { ChatShotsContext } from "./viewing";
import { chatShots } from "./shots";
import { useGlide } from "./glide";
import type * as Keys from "./keys";
import { useBubbleActions } from "./actions";
import { markOf, useShown } from "./shown";
import { EventBody, FoldLine, SystemLine } from "./SystemLine";
import { eventLabel, textLabel } from "./systemLines";
// The vault's import card draws from Settings' vault parts: a chunk of its own, asked for at once on the desktop and
// once the chat has shown on the web (a card is rare; its place is busy the moment it takes to come).
const VaultImportCardView = preloadable(() => import("./VaultImportCard").then((m) => m.VaultImportCardView));
if (onWeb()) preloadWhenIdle(VaultImportCardView);
else VaultImportCardView.preload().catch(() => undefined);
// The list's keys (one Tab stop, the arrows between bubbles: keys.ts) come as a chunk: at once on the desktop, on the
// web once the chat has shown, out of its first load. Until then the list has the browser's own keys.
let chatKeys: typeof Keys | undefined;
const loadKeys = () =>
  void import("./keys").then(
    (m) => (chatKeys = m),
    () => undefined,
  );
if (onWeb()) afterShown(loadKeys);
else loadKeys();
/** A screen's card (ScreenCard.tsx): out of the first chat's load, there before a chat with a screen needs it. */
const ScreenCard = preloadable(() => import("./ScreenCard").then((m) => m.ScreenCard));
preloadWhenIdle(ScreenCard);
import type { ChatItem as InlineItem } from "../../../shared/contracts";
import { TOP_BAR } from "../../../shared/frame";
import { ArtifactCard } from "../artifacts/ArtifactCard";
import { InlineChatItem } from "../inline";
import type { ProjectRef } from "./slots";
import { InlineText } from "./text";
import s from "./view.module.css";

function Top({ state, onLoadOlder }: { state: TopState; onLoadOlder: () => void }) {
  // Coming within a screen of the top of what is loaded asks for the page before it, so a reader scrolling up reads on
  // into it rather than stopping at the top while it loads (a Mac's scroll bounces off it there). The observer says so
  // once the line is that close, measured after a page that just landed has kept the place: the line it pushed farther
  // away asks for no more.
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (state !== "more" || !el) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) onLoadOlder();
      },
      { root: el.closest("[role=list]"), rootMargin: "100% 0px 0px 0px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [state, onLoadOlder]);
  return (
    <div ref={ref} className={s.top} data-glide="row">
      {state === "loading" ? (
        <Text size="xs" tone="quiet">
          Loading earlier messages…
        </Text>
      ) : state === "more" ? (
        <Button variant="ghost" onClick={onLoadOlder}>
          Load earlier messages
        </Button>
      ) : state === "held" ? (
        <Text size="xs" tone="quiet">
          Earlier messages load once you’re connected.
        </Text>
      ) : state === "reread" ? (
        <Text size="xs" tone="quiet">
          Earlier messages load once the newest are read.
        </Text>
      ) : (
        <Text size="xs" tone="quiet">
          This is the start of the conversation.
        </Text>
      )}
    </div>
  );
}

/**
 * A secret field or a gated command (F5). The hub's message carries the item; E1's stub contract doesn't type it
 * yet, so it is read from the message here until E1 moves to H1's generated contract.
 */
/** A window's last row, with more after it: coming within a screen of it reads the next page, as Top does the one before. */
function Bottom({ loading, onLoadNewer }: { loading: boolean; onLoadNewer: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (loading || !el) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) onLoadNewer();
      },
      { root: el.closest("[role=list]"), rootMargin: "0px 0px 100% 0px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [loading, onLoadNewer]);
  return (
    <div ref={ref} className={s.top} data-glide="row">
      {loading ? (
        <Text size="xs" tone="quiet">
          Loading later messages…
        </Text>
      ) : null}
    </div>
  );
}

function Inline({ item, enter }: { item: ChatItem; enter: Arrival | undefined }) {
  const inline = (item.message as { readonly item?: InlineItem } | undefined)?.item;
  // An integration's card names the project: "Ada wants to send an email".
  const ref = (item.message as { readonly projectRef?: ProjectRef } | undefined)?.projectRef;
  const project = useData((d) => (ref === undefined ? undefined : d.projects[projectKey(ref)]));
  const asker = project?.title;
  const e = useEnter(enter);
  return (
    <div className={cx(s.message, e.className)} style={e.style} data-entry="inline" data-glide="row">
      <Waited id={item.id}>
        {inline !== undefined ? (
          <InlineChatItem item={inline} asker={asker} />
        ) : (
          <Text size="xs" tone="quiet">
            {item.kind === "secret" ? "The lead needs a secret here." : "The lead wants to run a command that needs your approval."}
          </Text>
        )}
      </Waited>
    </div>
  );
}

/** An approval or a secret, ringed while it is what Show went to; its card takes the focus. */
function Waited({ id, children }: { id: string; children: ReactNode }) {
  const mark = markOf(useBubbleActions()?.shown, id);
  const box = useRef<HTMLDivElement>(null);
  const shown = useShown(box, mark, true);
  return (
    <div ref={box} className={cx(s.waitedBox, shown && s.waited)} tabIndex={shown ? -1 : undefined}>
      {children}
    </div>
  );
}

/** Every chat's rows' heights as last measured, by key: a chat opened again lays its rows out at their heights at once. */
const heights = new Map<string | number, number>();
/** The bot in the reply's place: its slot kept empty, then drawn; each while the reply streams or not. */
const WAKE: readonly Row[] = [false, true].flatMap((writing) => [false, true].map((shown): Row => ({ kind: "wake", key: "wake", writing, shown })));
const noop = () => {};
/** A lead text, opened: its bubbles, with no name over them (the label says whose). */
const LeadText = ({ row }: { row: Extract<Row, { kind: "message" }> }) => <MessageView row={{ ...row, head: false, run: false }} mineLatest={false} />;

const RowView = memo(function RowView(props: {
  row: Row;
  project: ProjectRef;
  /** This is the person's newest message: its receipt shows even once sent. */
  mineLatest: boolean;
  /** It came in while the chat was open: it enters. */
  enter: Arrival | undefined;
  onLoadOlder: () => void;
  onLoadNewer: () => void;
}) {
  const { row: r, project } = props;
  switch (r.kind) {
    case "top":
      return <Top state={r.state} onLoadOlder={props.onLoadOlder} />;
    case "bottom":
      return <Bottom loading={r.loading} onLoadNewer={props.onLoadNewer} />;
    case "history":
      return (
        <div className={s.day} role="separator" data-glide="row">
          <Text size="xs" tone="quiet">
            From before this chat
          </Text>
        </div>
      );
    case "day":
      return (
        <div className={s.day} role="separator" data-glide="row">
          <Text size="xs" tone="quiet">
            {r.label}
          </Text>
        </div>
      );
    case "new":
      return (
        <div className={s.day} role="separator" data-glide="row">
          <Text size="xs" tone="accent">
            New
          </Text>
        </div>
      );
    case "event": {
      // A line that isn't a message (a memory line, a setup change, a skill saved, the night's tidy or cleanup): its
      // label, opening to what it says.
      const m = r.item.message;
      const label = eventLabel(m);
      if (label !== undefined && m !== undefined) {
        return (
          <SystemLine id={r.key} label={label.label} at={shortClock(r.item.at)} entry="event">
            <EventBody project={project} message={m} />
          </SystemLine>
        );
      }
      // A lead's proposal to import items from the person's 1Password into the vault: Import or Dismiss.
      if (r.item.message?.vaultImport !== undefined) {
        return (
          <div className={s.quietRow} data-entry="event" data-glide="row">
            <Suspense fallback={<div aria-busy="true" />}>
              <VaultImportCardView card={r.item.message.vaultImport} at={shortClock(r.item.at)} />
            </Suspense>
          </div>
        );
      }
      // A report published in the chat: its card, which opens it in the panel's Artifacts.
      if (r.item.message?.artifact !== undefined) {
        return (
          <div className={s.quietRow} data-entry="event" data-glide="row">
            <ArtifactCard project={project} published={r.item.message.artifact} at={shortClock(r.item.at)} />
          </div>
        );
      }
      return (
        <div className={cx(s.quietRow, s.event)} data-entry="event" data-glide="row">
          <InlineText size="xs" tone="quiet" text={r.item.text} project={project} />
          <span className={s.eventTime}>{shortClock(r.item.at)}</span>
        </div>
      );
    }
    case "inline":
      return <Inline item={r.item} enter={props.enter} />;
    case "time":
      return (
        <div className={s.clock} role="separator" data-glide="row">
          <Text size="xs" tone="quiet" tabular>
            {r.label}
          </Text>
        </div>
      );
    case "message": {
      // A text between this bot's lead and another's: its label, opening to the text.
      const text = r.history ? undefined : textLabel(r.item.message);
      if (text !== undefined) {
        return (
          <SystemLine id={r.key} label={text.label} at={shortClock(r.item.at)} entry="lead-text" wide>
            <LeadText row={r} />
          </SystemLine>
        );
      }
      return <MessageView row={r} mineLatest={props.mineLatest} enter={props.enter} />;
    }
    case "fold":
      return <FoldLine row={r} project={project} render={(m) => (m.kind === "message" ? <LeadText row={m} /> : m.kind === "inline" ? <Inline item={m.item} enter={undefined} /> : null)} />;
    case "wake":
      return <WakeRow project={project} writing={r.writing} shown={r.shown} />;
    case "screen":
      return (
        <Suspense fallback={null}>
          <ScreenCard project={project} sessionId={r.sessionId} inChat={r.inChat} />
        </Suspense>
      );
  }
});

export function ChatList(props: {
  rows: readonly Row[];
  project: ProjectRef;
  onLoadOlder: () => void;
  /** A message to open at (a notification's link): scrolled to once it is loaded. */
  openAt?: number | undefined;
  /** Bumped to scroll to `openAt` again (Show, pressed twice). */
  openSeq?: number | undefined;
  /** The bubble in it to bring into view (Show's mark), by its key: a message can be taller than the view. */
  openPart?: string | undefined;
  /** Bumped when the reader sends: back to the end. */
  sent?: number;
  /** Bumped when the reader sends a reply: scrolled up, it stays, and Latest says it went; at the end, as a send. */
  replied?: number;
  /** What came in while the chat was open, by row key (arrivalsOf). */
  entering?: ReadonlyMap<string, Arrival> | undefined;
  /** It scrolls under the window's top row: its first row starts below it, and a row shown is brought in below it. */
  under?: boolean;
  /** The composer's island floats over the list's end: its room there, px, which the last row scrolls clear of. */
  inset?: number | undefined;
  /** Where Latest goes: the end of the island's band, beside the live strip rather than under it. */
  latestSlot?: HTMLElement | null | undefined;
  /**
   * A window far back (a search hit, a pin): it doesn't follow the end, its last row reads later pages, and Latest is
   * there all along and leaves it.
   */
  window?: { readonly onLoadNewer: () => void; readonly onLatest: () => void } | undefined;
  /** Where the reader is: the newest message in view, by id, or undefined at the end (Esc from search goes back there). */
  placeRef?: { current: (() => string | undefined) | undefined } | undefined;
}) {
  const { rows, openAt, openSeq, openPart, sent, entering } = props;
  const virtualizer = useRef<Virtualizer<HTMLDivElement, Element> | null>(null);
  const mineLatest = useMemo(() => rows.findLast(isMineRow)?.key, [rows]);
  useGlide(virtualizer, rows);

  // Open at the newest row and keep the end in view as rows measure and stream, until the reader scrolls. A link
  // (a notification's, or Show) opens the chat at a message instead, and keeps that message in view the same way:
  // through rows measuring and the window resizing, until the reader scrolls. Keyed by the message, not its index,
  // so older pages loading above it don't pin it again. A send pins the end again: your message and the lead's answer
  // land after the scroll to it, and the end isn't followed for a reader who had scrolled up.
  const openKey = openAt === undefined ? undefined : rows[openAt]?.key;
  const openIndex = useRef(openAt);
  const rowsNow = useRef(rows);
  useLayoutEffect(() => {
    openIndex.current = openAt;
    rowsNow.current = rows;
  });
  /** Lets go of the pin: the reader scrolled, or asked for the newest message. */
  const unpin = useRef<() => void>(undefined);
  /** Puts the pinned place back, called by the list after each commit before it paints (VirtualList onLayout). */
  const repin = useRef<() => void>(undefined);
  // A layout effect, so the chat's first frame is already at its end (or at the message it opens at): as an effect it
  // pinned after the first paint, and the chat opened at the rows' guessed heights' end (mid-chat for one never drawn
  // before, 4 px short for the island measured after the list) and moved there a frame later.
  useLayoutEffect(() => {
    const v = virtualizer.current;
    const el = v?.scrollElement;
    const inner = el?.firstElementChild;
    if (!v || !el || !inner) return;
    let pinned = true;
    const release = () => {
      pinned = false;
    };
    unpin.current = release;
    let tries = 0;
    /** The list's and the view's heights when the pin last placed it. */
    let placedAt = "";
    const heights = () => `${String(el.scrollHeight)} ${String(el.clientHeight)}`;
    const pin = () => {
      if (!pinned) return;
      place();
      holdScroll(v);
      placedAt = heights();
    };
    const place = () => {
      const at = openIndex.current;
      if (openKey === undefined || at === undefined) {
        if (el.scrollHeight - el.scrollTop - el.clientHeight >= 1) el.scrollTop = el.scrollHeight;
      }
      // Where you stopped reading goes at the top, with what's new under it.
      else if (openKey === "new") v.scrollToIndex(at, { align: "start" });
      else {
        // A bubble in it goes in the middle itself (the top, if it is taller than the view): a message's middle can
        // be a screen away from it. Until its row has mounted, the row goes there, and then the bubble, a frame on.
        const bubble = openPart === undefined ? null : el.querySelector(`[data-index="${String(at)}"] [data-part="${openPart}"]`);
        if (bubble === null) {
          v.scrollToIndex(at, { align: "center" });
          if (openPart !== undefined && tries++ < 10) requestAnimationFrame(pin);
          return;
        }
        const b = bubble.getBoundingClientRect();
        const top = el.scrollTop + b.top - el.getBoundingClientRect().top;
        v.scrollToOffset(b.height > el.clientHeight ? top : top + b.height / 2 - el.clientHeight / 2);
      }
    };
    pin();
    // After a commit, only when a height changed: a scroll that changed none (a page's scrollIntoView, a find) keeps its
    // place, as the resize observer alone left it.
    repin.current = () => {
      if (heights() !== placedAt) pin();
    };
    el.addEventListener("wheel", release, { passive: true });
    el.addEventListener("pointerdown", release);
    el.addEventListener("keydown", release);
    const ro = new ResizeObserver(pin);
    ro.observe(inner);
    ro.observe(el);
    return () => {
      release();
      repin.current = undefined;
      ro.disconnect();
      el.removeEventListener("wheel", release);
      el.removeEventListener("pointerdown", release);
      el.removeEventListener("keydown", release);
    };
  }, [openKey, openSeq, openPart, sent]);

  // An older page keeps the place. TanStack keeps the row at the scroll offset where it was, but at the very top that
  // row is the top line, or the day's line under it, both still first once the page lands below them: the view would
  // stay on the new page, whose top line asks for the one before, and so on to the start. So there the oldest
  // message read before stays where it was.
  const oldest = useRef<{ key: string | number | bigint; start: number }>(undefined);
  useLayoutEffect(() => {
    const v = virtualizer.current;
    if (!v) return;
    const was = oldest.current;
    const first = rows.findIndex((r) => "item" in r);
    const at = was === undefined ? -1 : rows.findIndex((r) => r.key === was.key);
    const row = v.measurementsCache[at];
    const offset = v.scrollOffset ?? 0;
    if (was !== undefined && row !== undefined && at > first && offset < was.start) v.scrollToOffset(offset + row.start - was.start);
    const now = v.measurementsCache[first];
    oldest.current = now === undefined ? undefined : { key: now.key, start: now.start };
  }, [rows]);

  // Scrolled up past the follow threshold (followOptions'), the newest message's key then; undefined at the end. Read
  // again as the rows or the view change size too: rows that measure shorter can bring the end into view with no
  // scroll, and Latest would stay beside the island at the end.
  const [awayFrom, setAwayFrom] = useState<string>();
  useEffect(() => {
    const el = virtualizer.current?.scrollElement;
    if (!el) return;
    const onScroll = () => {
      const away = el.scrollHeight - el.scrollTop - el.clientHeight > 24;
      setAwayFrom((from) => (away ? (from ?? newestKey(rowsNow.current)) : undefined));
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    const ro = new ResizeObserver(onScroll);
    ro.observe(el);
    if (el.firstElementChild) ro.observe(el.firstElementChild);
    return () => {
      el.removeEventListener("scroll", onScroll);
      ro.disconnect();
    };
  }, []);
  const inWindow = props.window;
  // A reply sent from up the chat stays there, until the reader is back at the end; one sent at the end goes to it.
  const { replied } = props;
  const away = awayFrom !== undefined || inWindow !== undefined;
  const [sentFrom, setSentFrom] = useState<string>();
  const [repliedWas, setRepliedWas] = useState(replied);
  if (replied !== repliedWas) {
    setRepliedWas(replied);
    if (away) setSentFrom(newestKey(rows));
  }
  if (sentFrom !== undefined && !away) setSentFrom(undefined);
  useEffect(() => {
    const v = virtualizer.current;
    if (replied === undefined || replied === 0 || !v || away) return;
    v.scrollToIndex(rows.length - 1, { align: "end" });
    // Once per reply.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [replied]);
  const latest = inWindow !== undefined ? (sentFrom !== undefined ? "Sent" : "Latest") : latestLabel(rows, awayFrom, sentFrom);
  const toLatest = () => {
    unpin.current?.();
    if (inWindow !== undefined) inWindow.onLatest();
    else virtualizer.current?.scrollToIndex(rows.length - 1, { align: "end" });
  };
  const { placeRef } = props;
  useEffect(() => {
    if (placeRef === undefined) return;
    placeRef.current = () => {
      const v = virtualizer.current;
      const el = v?.scrollElement;
      if (!v || !el || (inWindow === undefined && el.scrollHeight - el.scrollTop - el.clientHeight <= 24)) return undefined;
      const bottom = el.scrollTop + el.clientHeight;
      const seen = v.getVirtualItems().flatMap((i) => {
        const row = rowsNow.current[i.index];
        return i.start < bottom && row !== undefined && "item" in row ? [row.item.id] : [];
      });
      return seen.at(-1);
    };
    return () => {
      placeRef.current = undefined;
    };
  });
  const latestButton = (
    // A press keeps the cursor in the box: it would otherwise go to the button, which then goes.
    <Button variant="secondary" onMouseDown={(e) => e.preventDefault()} onClick={toLatest}>
      {latest} <span aria-hidden>↓</span>
    </Button>
  );
  const { latestSlot } = props;

  // The composer's island growing or shrinking with its words changes the room at the end. At the end, the end stays in
  // view: the last row moves up with the island in the same frame, as the pill grows (glide.ts doesn't glide for room
  // added after the rows). Scrolled up, however little (VirtualList's readerLeft), nothing moves.
  const { inset } = props;
  const insetWas = useRef(inset);
  useLayoutEffect(() => {
    const was = insetWas.current;
    insetWas.current = inset;
    const v = virtualizer.current;
    const el = v?.scrollElement;
    if (!v || !el || was === undefined || inset === undefined || was === inset) return;
    if (el.scrollHeight - (inset - was) - el.scrollTop - el.clientHeight <= v.options.scrollEndThreshold) v.scrollToOffset(el.scrollHeight - el.clientHeight);
  }, [inset]);

  // While your message waits on a reply, the bot in the reply's place after the rows (shared/wakeHold.ts): its slot
  // comes with your message, the bot in it a moment on, and the reply takes its place, whole or its first streamed
  // words. A reply begun with no words yet draws nothing: the slot stands for it, and with no slot (a message the lead
  // writes on its own turn) nothing does, so it comes once, with its words.
  const last = rows.at(-1);
  const writing = last?.kind === "message" && last.item.author === "lead" && last.item.state === "streaming";
  const streamed = writing && (last.item.text !== "" || last.item.attachments.length > 0);
  const key = projectKey(props.project);
  const waits = useChatWake(key, writing) !== undefined && !streamed;
  const answered = useData((st) => answeredIn(st.chats[key]?.messages));
  const wake = useWakeHold(waits, answered || streamed);
  const shown = useMemo((): readonly Row[] => {
    const cut = writing && !streamed ? rows.slice(0, -1) : rows;
    return wake.slot ? [...cut, WAKE[Number(writing) * 2 + Number(wake.shown)] as Row] : cut;
  }, [rows, writing, streamed, wake.slot, wake.shown]);
  // The picture viewer steps through the whole chat's pictures, not only the message's: read when it opens, so a
  // streamed word re-renders no other message.
  const pictures = useCallback(() => chatShots(rowsNow.current.flatMap(rowItems).flatMap((r) => (r.kind === "message" ? [r.item] : []))), []);
  return (
    <div className={s.log}>
      <ChatShotsContext.Provider value={pictures}>
        <VirtualList
          items={shown}
          getKey={(r) => r.key}
          estimateSize={56}
          heights={heights}
          // The list runs on behind the composer's island; its end keeps the island's room, so the last row scrolls
          // clear of it and a new bubble rises from behind the island. Its first measure lands before the first paint;
          // until then, a one-line island's.
          paddingEnd={inset ?? 100}
          followOutput={inWindow === undefined}
          startAtEnd
          paddingStart={props.under === true ? TOP_BAR : 0}
          className={s.scroller}
          virtualizerRef={virtualizer}
          onLayout={() => repin.current?.()}
          aria-label="Conversation with the lead"
          tabIndex={0}
          onKeyDown={(e) => chatKeys?.onChatKey(e)}
          onFocus={(e) => chatKeys?.onChatFocus(e)}
          renderItem={(r) => (
            <RowView
              row={r}
              project={props.project}
              mineLatest={r.key === mineLatest}
              enter={entering?.get(r.key)}
              onLoadOlder={props.onLoadOlder}
              onLoadNewer={inWindow?.onLoadNewer ?? noop}
            />
          )}
        />
      </ChatShotsContext.Provider>
      {latest === undefined ? null : latestSlot ? (
        createPortal(latestButton, latestSlot)
      ) : (
        <div className={s.latest}>{latestButton}</div>
      )}
    </div>
  );
}
