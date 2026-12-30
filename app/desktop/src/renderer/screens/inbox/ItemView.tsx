// One question by itself, over the chat, which keeps its place under it: the last few messages up to it, what you two
// said about it since, and its card at the end, where the box answers it.
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { pageItem, type ChatItem } from "../../src/data/chat";
import { useData, useToolQuery } from "../../src/data/react";
import { selectWindowTail } from "../../src/data/selectors";
import { cx } from "../../ui";
import { BubbleActionsContext, type BubbleActions } from "../chat/actions";
import { quoteOf, replyOf } from "../chat/bubbles";
import type { RowView } from "../chat/ChatList";
import { prepareRows, type Row, type RowsInput } from "../chat/model";
import { ScreenCard } from "../chat/ScreenCard";
import { useSessions } from "../sessions/hub";
import { Aside, Card, YES_NO, type CardState } from "./Card";
import { askKey, followPrefix, type Entry, type Inbox } from "./inbox";
import { focusBox } from "./keys";
import type { InboxView } from "./on";
import { useOf } from "./use";
import v from "../chat/view.module.css";
import s from "./inbox.module.css";

/** This many messages lead up to the question. */
const BEFORE = 6;
const none = () => undefined;

/**
 * The question's part of the chat: the messages up to it, from the last other question on that still waits (`others`),
 * which is about something else and has its own page; then yours about it and what the bot said to them.
 */
export const about = (items: readonly ChatItem[], messageId: string, text: string, others: ReadonlySet<string>, part = 0, live: readonly ChatItem[] = []): readonly ChatItem[] => {
  const at = items.findIndex((i) => i.id === messageId);
  const before = items.slice(Math.max(0, at - BEFORE), Math.max(0, at));
  const out = at < 0 ? [] : [...before.slice(before.findLastIndex((i) => others.has(i.id)) + 1), ...items.slice(at, at + 1)];
  const quote = quoteOf(text);
  const prefix = followPrefix(messageId, part);
  const mine = new Set<string>();
  const known = live.length === 0 ? undefined : new Set(items.map((i) => i.id));
  const recent = known === undefined ? [] : live.filter((i) => !known.has(i.id));
  // Older clients only quoted the text. Do not assign one quote to two questions.
  const matches = (i: ChatItem) => i.author === "lead" && i.id !== messageId && quoteOf(i.text) === quote;
  const aboutThis = (i: ChatItem) => {
    const target = i.message?.replyTo ?? i.replyTo;
    if (i.message?.inbox === true) return false;
    if (target !== undefined) return target.messageId === messageId && target.part === part;
    if (i.clientRequestId?.startsWith("follow-") === true) return i.clientRequestId.startsWith(prefix);
    return replyOf(i.text)?.quote === quote && (items[at]?.message?.parts?.length ?? 0) <= 1 && !items.some(matches) && !recent.some(matches);
  };
  const append = (rows: readonly ChatItem[]) => {
    let following = false;
    for (const i of rows) {
      if (i.author === "human") {
        following = aboutThis(i);
        if (following) mine.add(i.id);
      } else {
        if (i.author !== "lead") continue;
        const m = i.message;
        const ids = [...(m?.addressed ?? []), ...(m?.answers ? [m.answers.messageId] : []), ...(m?.parts?.flatMap((p) => p.answers?.messageId ?? []) ?? [])];
        if (ids.length > 0) following = ids.every((id) => mine.has(id));
        else if (m?.addressed !== undefined || others.has(i.id)) following = false;
      }
      if (following) out.push(i);
      if (i.author === "lead") following = false;
    }
  };
  if (at >= 0) append(items.slice(at + 1));
  // Keep the live tail even when the question itself is on an older page. Never carry context across the gap.
  append(recent);
  return out;
};

export interface ItemProps {
  input: RowsInput;
  actions: BubbleActions;
  active: boolean;
  // Importing ChatList from the lazy inbox splits its dependencies into dozens of extra files at startup.
  RowView: typeof RowView;
}

export function ItemView({ view, ...props }: ItemProps & { view: InboxView }) {
  const { inbox, id } = view;
  const entry = useOf(inbox, useCallback((i) => i.entry(id), [id]));
  return entry === undefined ? null : <Item key={id} inbox={inbox} entry={entry} {...props} />;
}

function Item({ inbox, entry, input, actions, active, RowView }: ItemProps & { inbox: Inbox; entry: Entry }) {
  const { item } = entry;
  const { project } = actions;
  const { messageId } = item;
  const live = useData(selectWindowTail(inbox.key));
  const here = messageId !== undefined && input.items.some((i) => i.id === messageId);
  const page = useToolQuery("chat_history", useMemo(() => ({ projectRef: project, around: messageId ?? "", limit: 2 * BEFORE + 1 }), [project, messageId]), { enabled: messageId !== undefined && !here }).data;
  // As they were when it opened: answering another one meanwhile moves nothing here.
  const [others] = useState(() => new Set([...inbox.now().entries.values()].flatMap((e) => (e.state === "waiting" && e.id !== entry.id && e.item.messageId !== undefined && e.item.messageId !== messageId ? [e.item.messageId] : []))));
  const items = useMemo(
    () => (messageId === undefined ? [] : about(here ? input.items : (page?.messages.map(pageItem) ?? []), messageId, item.text, others, item.part, live ?? (here ? [] : input.items))),
    [here, input, live, page, messageId, item.text, item.part, others],
  );
  const screen = useSessions(project).find((x) => x.id === item.sessionId)?.id;
  const only = askKey(messageId ?? "", item.part);
  const { rows, card } = useMemo(() => {
    const rowsOf = (of: readonly ChatItem[]) =>
      prepareRows(undefined, { items: of, hasOlder: false, loadingOlder: false, me: input.me, names: input.names, nowMs: input.nowMs }).rows.filter((r) => r.kind !== "top" && r.kind !== "wake" && r.kind !== "starters");
    // What brings its own buttons (an approval, a login to save) is drawn as the chat draws it, last.
    const asked = item.kind === "card" ? (items.find((i) => i.id === messageId) ?? (item.message === undefined ? undefined : pageItem(item.message))) : undefined;
    const drawn = asked === undefined ? [] : rowsOf([asked]).filter((r) => r.kind !== "day" && r.kind !== "time");
    return { rows: rowsOf(drawn.length === 0 ? items : items.filter((i) => i !== asked)), card: drawn };
  }, [items, item, messageId, input.me, input.names, input.nowMs]);
  const own = card.length > 0 || screen !== undefined;
  const inside = useMemo((): BubbleActions => ({ ...actions, inbox: { only }, reply: focusBox, shown: undefined }), [actions, only]);
  const block = items.find((i) => i.id === messageId)?.message?.parts?.[item.part ?? 0]?.block;
  const reply = useOf(inbox, useCallback((i) => i.replyTo(only), [only]));
  const state: CardState =
    entry.state === "waiting"
      ? { takes: actions.closed !== true }
      : { takes: false, held: entry.state === "held" && entry.undoId !== undefined, said: entry.said ?? (reply === undefined ? { text: "" } : { text: reply.text, files: reply.attachments }) };

  // It opens at its end, on the question, and stays there as more is said about it, unless the reader went up.
  const box = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  useLayoutEffect(() => {
    if (atEnd.current && box.current !== null) box.current.scrollTop = box.current.scrollHeight;
  }, [rows, entry]);

  const ask = item.kind === "question";
  const draw = (r: Row) => <RowView key={r.key} row={r} project={project} mineLatest={false} enter={undefined} active={active} onLoadOlder={none} onLoadNewer={none} />;
  return (
    <div className={cx(v.log, s.item)} data-inbox-item="">
      <div
        ref={box}
        className={s.scroller}
        onScroll={(e) => {
          const el = e.currentTarget;
          atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        }}
      >
        <BubbleActionsContext.Provider value={inside}>
          <div className={s.rows}>
            {rows.map(draw)}
            {own ? (
              <div data-own="">
                {card.map(draw)}
                {screen === undefined ? null : <ScreenCard project={project} sessionId={screen} />}
              </div>
            ) : null}
            <div className={v.message}>
              {own ? (
                <Aside inbox={inbox} id={entry.id} state={state} />
              ) : (
                <Card
                  inbox={inbox}
                  id={entry.id}
                  project={project}
                  question={item.text}
                  options={ask ? (item.options ?? (block?.kind === "ask" ? (block.options ?? YES_NO) : [])) : []}
                  state={state}
                  failed={entry.failed}
                />
              )}
            </div>
          </div>
        </BubbleActionsContext.Provider>
      </div>
    </div>
  );
}
