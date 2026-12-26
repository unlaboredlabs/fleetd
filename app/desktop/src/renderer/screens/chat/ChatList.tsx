// The lead chat as a virtualized list: only the rows on screen render, each measured to its wrapped height. It
// opens at the newest message and stays there as rows measure and new ones stream in, until the reader scrolls
// (the follow rule is T3 Code's: apps/web MessagesTimeline.logic.ts). Scrolling to the top loads older pages; the
// list keeps its place while they arrive above. Scrolled up, a button counts what arrived below and goes back to it.
import type { Virtualizer } from "@tanstack/react-virtual";
import { memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { afterShown, Button, cx, holdScroll, preloadable, preloadWhenIdle, Text, VirtualList } from "../../ui";
import { useData } from "../../src/data/react";
import { projectKey } from "../../src/data/store";
import type { ChatItem } from "../../src/data/chat";

import { shortClock } from "./format";
import type { Arrival } from "../../../shared/arrivals";
import { isBotRelay, isMineRow, latestLabel, newestKey, rowItems, type Row, type TopState } from "./model";
import { replied as answeredIn } from "../../../shared/wake";
import { useWakeHold } from "../../../shared/wakeHold";
import { useChatWake, useTransientStatus } from "./wake";
import { WakeRow } from "./WakeRow";
import { Starters } from "./EmptyChat";
import { MessageView, useEnter } from "./Bubble";
import { ChatShotsContext } from "./viewing";
import { useGlide } from "./glide";
import type * as Keys from "./keys";
import { useBubbleActions } from "./actions";
import { markOf, useShown } from "./shown";
import { EventBody, FoldLine, SystemLine } from "./SystemLine";
import { eventLabel, relayRun } from "./systemLines";
import { RelayGroup } from "./RelayGroup";
import { keepPlace } from "./keptPlace";
// The vault's import card draws from Settings' vault parts: a chunk of its own, loaded once the first chat has shown.
const VaultImportCardView = preloadable(() => import("./VaultImportCard").then((m) => m.VaultImportCardView));
preloadWhenIdle(VaultImportCardView);
// The list's keys (one Tab stop, the arrows between bubbles: keys.ts) come as a chunk once the first chat has shown.
let chatKeys: typeof Keys | undefined;
const loadKeys = () =>
  void import("./keys").then(
    (m) => (chatKeys = m),
    () => undefined,
  );
afterShown(loadKeys);
/** A screen's card (ScreenCard.tsx): out of the first chat's load, there before a chat with a screen needs it. */
const ScreenCard = preloadable(() => import("./ScreenCard").then((m) => m.ScreenCard));
preloadWhenIdle(ScreenCard);
import type { ChatBlock, ChatItem as InlineItem, PersonRef } from "../../../shared/contracts";
import { imageFit } from "./attachments";
import { TOP_BAR } from "../../../shared/frame";
import { isBotCard } from "../../../shared/proposal";
import { ProjectAvatar } from "../projects/ProjectAvatar";
import { ArtifactCard } from "../artifacts/ArtifactCard";
import { InlineChatItem } from "../inline";
import { useOther, WaitsOn } from "../inline/waitsOn";
import type { ProjectRef } from "./slots";
import { InlineText } from "./text";
import s from "./view.module.css";

function Top({ state, active, onLoadOlder }: { state: TopState; active: boolean; onLoadOlder: () => void }) {
  // Coming within a screen of the top of what is loaded asks for the page before it, so a reader scrolling up reads on
  // into it rather than stopping at the top while it loads (a Mac's scroll bounces off it there). The observer says so
  // once the line is that close, measured after a page that just landed has kept the place: the line it pushed farther
  // away asks for no more. Gated on `active` so hidden pooled chats never page trimmed history in the background.
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!active || state !== "more" || !el) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) onLoadOlder();
      },
      { root: el.closest("[role=list]"), rootMargin: "100% 0px 0px 0px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [active, state, onLoadOlder]);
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
function Bottom({ loading, active, onLoadNewer }: { loading: boolean; active: boolean; onLoadNewer: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!active || loading || !el) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) onLoadNewer();
      },
      { root: el.closest("[role=list]"), rootMargin: "0px 0px 100% 0px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [active, loading, onLoadNewer]);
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
      {/* Around it all, so what Show went to takes the focus once its card is there. */}
      <Suspense fallback={<div aria-busy="true" />}>
        <Waited id={item.id}>
          {inline !== undefined ? (
            <InlineChatItem item={inline} asker={asker} face={project === undefined ? null : <ProjectAvatar project={project} size={20} />} />
          ) : (
            <Text size="xs" tone="quiet">
              {asker || "The bot"} {item.kind === "secret" ? "needs a secret here." : "wants to run a command that needs your approval."}
            </Text>
          )}
        </Waited>
      </Suspense>
    </div>
  );
}

/** A lead's proposal to bring items from 1Password, which names its bot as an approval does. */
function VaultImport({ project: ref, whose, ...card }: { project: ProjectRef; whose: PersonRef | undefined } & Pick<ComponentProps<typeof VaultImportCardView>, "card" | "at">) {
  const project = useData((d) => d.projects[projectKey(ref)]);
  return (
    <WaitsOn value={useOther(whose)}>
      <VaultImportCardView {...card} asker={project?.title} face={project === undefined ? null : <ProjectAvatar project={project} size={20} />} />
    </WaitsOn>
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
const STARTERS: Row = { kind: "starters", key: "starters" };
const noop = () => {};

const RowView = memo(function RowView(props: {
  row: Row;
  project: ProjectRef;
  /** This is the person's newest message: its receipt shows even once sent. */
  mineLatest: boolean;
  /** The row right before this one was also a bot-to-bot relay, so consecutive relays stack tightly. */
  afterRelay?: boolean | undefined;
  /** It came in while the chat was open: it enters. */
  enter: Arrival | undefined;
  active: boolean;
  onLoadOlder: () => void;
  onLoadNewer: () => void;
}) {
  const { row: r, project } = props;
  switch (r.kind) {
    case "top":
      return <Top state={r.state} active={props.active} onLoadOlder={props.onLoadOlder} />;
    case "bottom":
      return <Bottom loading={r.loading} active={props.active} onLoadNewer={props.onLoadNewer} />;
    case "history":
      return (
        <div className={s.day} role="separator" data-glide="row">
          <Text size="xs" tone="quiet">
            From before this chat
          </Text>
        </div>
      );
    case "day":
    case "time":
      // A day's first message, or one after a long pause: its day and time, one quiet centred line ("Today 10:27 AM").
      return (
        <div className={s.stamp} role="separator" data-glide="row" data-stamp={r.kind}>
          <Text size="xs" tone="quiet" tabular>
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
              <VaultImport card={r.item.message.vaultImport} at={shortClock(r.item.at)} project={project} whose={r.item.message.for} />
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
    case "message":
      return <MessageView row={r} project={project} mineLatest={props.mineLatest} afterRelay={props.afterRelay} enter={props.enter} />;
    case "fold": {
      const bot = relayRun(r);
      if (bot !== undefined)
        return <RelayGroup row={r} name={bot} afterRelay={props.afterRelay === true} render={(m) => <MessageView row={m} project={project} mineLatest={false} afterRelay enter={undefined} />} />;
      return <FoldLine row={r} project={project} render={(m) => (m.kind === "inline" ? <Inline item={m.item} enter={undefined} /> : null)} />;
    }
    case "starters":
      return <Starters project={project} className={s.startersRow} />;
    case "wake":
      return <WakeRow project={project} writing={r.writing} shown={r.shown} />;
    case "screen":
      return (
        <Suspense fallback={null}>
          <ScreenCard project={project} sessionId={r.sessionId} />
        </Suspense>
      );
  }
});

/** Rough content-based height estimate (px) for unmeasured rows so cold switches and upward paging mount the right count. */
const estimateBlockSize = (b: ChatBlock): number => {
  switch (b.kind) {
    case "chart":
      return 260;
    case "table":
      return Math.min(440, 76 + Math.min(b.rows.length, 10) * 32);
    case "diff":
      return Math.min(540, 68 + Math.max(1, b.files?.length ?? 1) * 140);
    case "image":
    case "clip":
      if (b.width !== undefined && b.height !== undefined) {
        return imageFit(b.width, b.height, 1, { width: 420, height: 320 }).height + (b.caption !== undefined ? 28 : 8);
      }
      return 260;
    case "agent":
      return 92;
    case "checklist":
      return 56 + b.items.length * 26;
    case "ask":
      return 116;
    case "pr":
    case "file":
    case "preview":
      return 76;
  }
};

const estimateTextSize = (text: string, start = 0, end = text.length): number => {
  const len = Math.max(0, end - start);
  if (len === 0) return 0;
  let lines = 1;
  for (let i = start; i < end; i++) if (text.charCodeAt(i) === 10) lines++;
  const wrapped = Math.ceil(len / 72);
  return 28 + Math.max(lines, wrapped) * 21;
};

const estimateRowSize = (r: Row): number => {
  switch (r.kind) {
    case "top":
    case "bottom":
    case "history":
    case "day":
    case "time":
    case "new":
    case "event":
    case "fold":
      return 36;
    case "wake":
      return 44;
    case "starters":
      return 190;
    case "screen":
      return 260;
    case "inline": {
      const card = (r.item.message as { readonly item?: InlineItem } | undefined)?.item;
      // A proposed bot's card is one size in every state (inline/BotCard.module.css).
      return card !== undefined && isBotCard(card) ? 147 : 116;
    }
    case "message": {
      const item = r.item;
      let h = r.reply !== undefined ? 44 : 16;
      const parts = item.message?.parts;
      if (parts !== undefined && parts.length > 0) {
        for (const p of parts) {
          h += p.block !== undefined ? estimateBlockSize(p.block) : estimateTextSize(item.text, p.start, p.end);
          h += 8;
        }
      } else {
        h += estimateTextSize(item.text);
      }
      for (const a of item.attachments) {
        h += a.mime.startsWith("image/") ? 220 : 48;
      }
      return Math.max(44, h);
    }
  }
};

/** Fast 32-bit FNV-1a hash of text, cached per ChatItem so rowHeightToken never concatenates full message bodies. */
const itemTextHash = new WeakMap<ChatItem, number>();
const textHashOf = (it: ChatItem): number => {
  const cached = itemTextHash.get(it);
  if (cached !== undefined) return cached;
  const s = it.text;
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  const out = h >>> 0;
  itemTextHash.set(it, out);
  return out;
};

/** Value-based content token for a row's cached height so warm switches survive ChatItem wrapper rebuilds (trimAway). */
const rowHeightToken = (r: Row): string => {
  if ("item" in r) {
    const it = r.item;
    const parts = it.message?.parts?.length ?? 0;
    const replyTarget = r.kind === "message" ? (r.reply?.target ?? "") : "";
    return `${it.state}:${String(it.text.length)}:${String(textHashOf(it))}:${String(parts)}:${String(it.attachments.length)}:${it.error?.code ?? ""}:${it.delivery ?? ""}:${replyTarget}`;
  }
  if (r.kind === "day" || r.kind === "time") return r.label;
  if (r.kind === "fold") return String(r.rows.length);
  if (r.kind === "top") return r.state;
  if (r.kind === "bottom") return r.loading ? "1" : "0";
  return r.key;
};
const rowKey = (r: Row): string => r.key;

export const ChatList = memo(function ChatList(props: {
  rows: readonly Row[];
  project: ProjectRef;
  onLoadOlder: () => void;
  /** A message to open at (a notification's link): scrolled to once it is loaded. */
  openAt?: number | undefined;
  /** Bumped to scroll to `openAt` again (Show, pressed twice). */
  openSeq?: number | undefined;
  /** The bubble in it to bring into view (Show's mark), by its key: a message can be taller than the view. */
  openPart?: string | undefined;
  /** Where `openAt`'s row goes instead of the middle: its top this far above the view's top, px (a place kept across a
   * reload, keptPlace.ts). */
  openTop?: number | undefined;
  /** Bumped when a pooled chat becomes active again (or receives a new target message) so initial placement re-runs. */
  visitSeq?: number;
  /** Nobody has written to the bot yet: what to ask it, under what it said. */
  starters?: boolean;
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
  /** Whether this chat is the active visible pane (default true). */
  active?: boolean;
  /** Where the reader is: the newest message in view, by id, or undefined at the end (Esc from search goes back there). */
  placeRef?: { current: (() => string | undefined) | undefined } | undefined;
}) {
  const { rows, openAt, openSeq, openPart, openTop, visitSeq = 0, sent, entering, active = true, starters = false } = props;
  const virtualizer = useRef<Virtualizer<HTMLDivElement, Element> | null>(null);
  const mineLatest = useMemo(() => rows.findLast(isMineRow)?.key, [rows]);
  useGlide(virtualizer, rows, active);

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
  /** Whether the view is where the reader put it: they scrolled there, or asked for that message. Only such a place is
   * kept across a reload; one the app or a resize left the list at isn't where anyone was reading. */
  const theirs = useRef(false);
  /** The reader's own scrolling has been seen since the list was placed: a wheel, a finger, a key or its scroll bar. */
  const scrolling = useRef(false);
  const onScrolled = useCallback(() => {
    if (scrolling.current) theirs.current = true;
  }, []);
  // A layout effect, so the chat's first frame is already at its end (or at the message it opens at): as an effect it
  // pinned after the first paint, and the chat opened at the rows' guessed heights' end (mid-chat for one never drawn
  // before, 4 px short for the island measured after the list) and moved there a frame later.
  useLayoutEffect(() => {
    if (!active) return;
    const v = virtualizer.current;
    const el = v?.scrollElement;
    const inner = el?.firstElementChild;
    if (!v || !el || !inner) return;
    let pinned = true;
    theirs.current = openKey !== undefined && openKey !== "new";
    scrolling.current = false;
    let ro: ResizeObserver | undefined;
    const release = () => {
      if (!pinned) return;
      pinned = false;
      repin.current = undefined;
      ro?.disconnect();
      ro = undefined;
    };
    unpin.current = release;
    const input = (e: Event) => {
      // A press on a message moves nothing; one on the list's own box is on its scroll bar.
      if (e.type !== "pointerdown" || e.target === el) scrolling.current = true;
      release();
    };
    let tries = 0;
    /** The list's and the view's heights when the pin last placed it. */
    let placedAt = "";
    const dims = (fromObserver: boolean) => {
      if (!fromObserver) {
        const total = v.getTotalSize();
        const view = v.scrollRect?.height ?? 0;
        if (total > 0 && view > 0) return { h: Math.max(total, view), view };
      }
      return { h: el.scrollHeight, view: el.clientHeight };
    };
    const heights = (fromObserver = false) => {
      const d = dims(fromObserver);
      return `${String(d.h)} ${String(d.view)}`;
    };
    const pin = (fromObserver = false) => {
      if (!pinned) return;
      place(fromObserver);
      if (openKey !== undefined) holdScroll(v);
      placedAt = heights(fromObserver);
    };
    const place = (fromObserver: boolean) => {
      const at = openIndex.current;
      if (openKey === undefined || at === undefined) {
        const d = dims(fromObserver);
        const target = Math.max(0, d.h - d.view);
        const cur = fromObserver ? el.scrollTop : (v.scrollOffset ?? el.scrollTop);
        if (target - cur >= 1) {
          el.scrollTop = fromObserver ? d.h : target;
          holdScroll(v);
        }
      }
      // Where you stopped reading goes at the top, with what's new under it.
      else if (openKey === "new") v.scrollToIndex(at, { align: "start" });
      // A place kept across a reload: the same line at the top, its row's start read again as the rows above measure.
      else if (openTop !== undefined) {
        const row = v.measurementsCache[at];
        if (row === undefined) v.scrollToIndex(at, { align: "start" });
        else v.scrollToOffset(row.start + openTop);
      }
      else {
        // A bubble in it goes in the middle itself (the top, if it is taller than the view): a message's middle can
        // be a screen away from it. Until its row has mounted, the row goes there, and then the bubble, a frame on.
        const bubble = openPart === undefined ? null : el.querySelector(`[data-index="${String(at)}"] [data-part="${openPart}"]`);
        if (bubble === null) {
          v.scrollToIndex(at, { align: "center" });
          if (openPart !== undefined && tries++ < 10) requestAnimationFrame(() => pin(true));
          return;
        }
        const b = bubble.getBoundingClientRect();
        const top = el.scrollTop + b.top - el.getBoundingClientRect().top;
        v.scrollToOffset(b.height > el.clientHeight ? top : top + b.height / 2 - el.clientHeight / 2);
      }
    };
    pin(false);
    // After a commit, only when pinned and a height changed: never read scrollHeight once the reader scrolled.
    repin.current = () => {
      if (pinned && heights(false) !== placedAt) pin(false);
    };
    el.addEventListener("wheel", input, { passive: true });
    el.addEventListener("touchmove", input, { passive: true });
    el.addEventListener("pointerdown", input);
    el.addEventListener("keydown", input);
    ro = new ResizeObserver(() => pin(true));
    ro.observe(inner);
    ro.observe(el);
    return () => {
      release();
      el.removeEventListener("wheel", input);
      el.removeEventListener("touchmove", input);
      el.removeEventListener("pointerdown", input);
      el.removeEventListener("keydown", input);
    };
  }, [openKey, openSeq, openPart, openTop, sent, visitSeq, active]);

  // An older page keeps the place. TanStack keeps the row at the scroll offset where it was, but at the very top that
  // row is the top line, or the day's line under it, both still first once the page lands below them: the view would
  // stay on the new page, whose top line asks for the one before, and so on to the start. So there the oldest
  // message read before stays where it was.
  const oldest = useRef<{ key: string | number | bigint; start: number }>(undefined);
  useLayoutEffect(() => {
    if (!active) {
      oldest.current = undefined;
      return;
    }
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
  }, [rows, active]);

  // Scrolled up past the follow threshold (followOptions'), the newest message's key then; undefined at the end.
  // Driven by VirtualList's single consolidated scroll/resize observer so scrolling never duplicates scrollHeight reads.
  const [awayFrom, setAwayFrom] = useState<string>();
  const onAwayChange = useCallback((isAway: boolean) => {
    setAwayFrom((from) => (isAway ? (from ?? newestKey(rowsNow.current)) : undefined));
  }, []);
  const inWindow = props.window;
  const windowNow = useRef(inWindow);
  useLayoutEffect(() => {
    windowNow.current = inWindow;
  });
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
  // Its place, for a reload or an update's restart to open at again (keptPlace.ts): the message at the view's top and how
  // far down it the top is, while the reader has it scrolled back from its end or open far back; nothing at its end.
  const placeKey = projectKey(props.project);
  useEffect(() => {
    if (!active) return undefined;
    return keepPlace(placeKey, () => {
      const v = virtualizer.current;
      const el = v?.scrollElement;
      if (!v || !el || !theirs.current || (windowNow.current === undefined && el.scrollHeight - el.scrollTop - el.clientHeight <= 24)) return undefined;
      const top = el.scrollTop;
      for (const i of v.getVirtualItems()) {
        const row = rowsNow.current[i.index];
        const first = row === undefined ? undefined : rowItems(row)[0];
        if (first !== undefined && i.end > top) return { id: first.item.id, top: top - i.start };
      }
      return undefined;
    });
  }, [active, placeKey]);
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
  const status = useTransientStatus(key);
  const answered = useData((st) => answeredIn(st.chats[key]?.messages));
  const wake = useWakeHold(waits, answered || streamed);
  const hasWake = wake.slot || status !== undefined;
  const wakeShown = wake.shown || status !== undefined;
  const shown = useMemo((): readonly Row[] => {
    const cut = writing && !streamed ? rows.slice(0, -1) : rows;
    const all = hasWake ? [...cut, WAKE[Number(writing) * 2 + Number(wakeShown)] as Row] : cut;
    return starters && !writing && !hasWake ? [...all, STARTERS] : all;
  }, [rows, writing, streamed, hasWake, wakeShown, starters]);
  // The picture viewer steps through the whole chat's pictures, not only the message's: read when it opens, so a
  // streamed word re-renders no other message.
  const pictures = useCallback(() => rowsNow.current.flatMap(rowItems).flatMap((r) => (r.kind === "message" ? [r.item] : [])), []);
  const onLayout = useCallback(() => repin.current?.(), []);
  return (
    <div className={s.log}>
      <ChatShotsContext.Provider value={pictures}>
        <VirtualList
          items={shown}
          getKey={rowKey}
          getHeightToken={rowHeightToken}
          estimateSize={estimateRowSize}
          heights={heights}
          overscan={5}
          active={props.active ?? true}
          // The list runs on behind the composer's island; its end keeps the island's room, so the last row scrolls
          // clear of it and a new bubble rises from behind the island. Its first measure lands before the first paint;
          // until then, a one-line island's.
          paddingEnd={inset ?? 100}
          followOutput={inWindow === undefined}
          startAtEnd
          initialIndex={openAt}
          onAwayChange={onAwayChange}
          paddingStart={props.under === true ? TOP_BAR : 0}
          className={s.scroller}
          virtualizerRef={virtualizer}
          onLayout={onLayout}
          onScrolled={onScrolled}
          aria-label="Conversation with the bot"
          tabIndex={0}
          onKeyDown={(e) => chatKeys?.onChatKey(e)}
          onFocus={(e) => chatKeys?.onChatFocus(e)}
          renderItem={(r, index) => {
            const prev = index > 0 ? shown[index - 1] : undefined;
            const afterRelay = prev !== undefined && (prev.kind === "message" ? isBotRelay(prev.item, prev.history) : prev.kind === "fold" && relayRun(prev) !== undefined);
            return (
              <RowView
                row={r}
                project={props.project}
                mineLatest={r.key === mineLatest}
                afterRelay={afterRelay}
                enter={entering?.get(r.key)}
                active={active}
                onLoadOlder={props.onLoadOlder}
                onLoadNewer={inWindow?.onLoadNewer ?? noop}
              />
            );
          }}
        />
      </ChatShotsContext.Provider>
      {latest === undefined ? null : latestSlot ? (
        createPortal(latestButton, latestSlot)
      ) : (
        <div className={s.latest}>{latestButton}</div>
      )}
    </div>
  );
});
