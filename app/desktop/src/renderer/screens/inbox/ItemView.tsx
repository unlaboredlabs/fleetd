// One question by itself, over the chat, which keeps its place under it: the last few messages up to it, what you two
// said about it since, and its card at the end, where the box answers it.
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { pageItem, type ChatItem } from "../../src/data/chat";
import { useData, useToolQuery } from "../../src/data/react";
import { projectKey } from "../../src/data/store";
import { cx } from "../../ui";
import { BubbleActionsContext, type BubbleActions } from "../chat/actions";
import { quoteOf, replyOf } from "../chat/bubbles";
import { RowView } from "../chat/ChatList";
import { prepareRows, type RowsInput } from "../chat/model";
import { ScreenCard } from "../chat/ScreenCard";
import { InlineChatItem } from "../inline";
import { ProjectAvatar } from "../projects/ProjectAvatar";
import { useSessions } from "../sessions/hub";
import { Aside, Card, YES_NO, type CardState } from "./Card";
import { askKey, type Entry, type Inbox } from "./inbox";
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
export const about = (items: readonly ChatItem[], messageId: string, text: string, others: ReadonlySet<string>): readonly ChatItem[] => {
  const at = items.findIndex((i) => i.id === messageId);
  if (at === -1) return [];
  const quote = quoteOf(text);
  const before = items.slice(Math.max(0, at - BEFORE), at);
  const out = [...before.slice(before.findLastIndex((i) => others.has(i.id)) + 1), ...items.slice(at, at + 1)];
  let mine = false;
  for (const i of items.slice(at + 1)) {
    if (i.author === "human") mine = replyOf(i.text)?.quote === quote;
    if (mine) out.push(i);
  }
  return out;
};

export function ItemView({ view, input, actions, active }: { view: InboxView; input: RowsInput; actions: BubbleActions; active: boolean }) {
  const { inbox, id } = view;
  const entry = useOf(inbox, useCallback((i) => i.entry(id), [id]));
  return entry === undefined ? null : <Item key={id} inbox={inbox} entry={entry} input={input} actions={actions} active={active} />;
}

function Item({ inbox, entry, input, actions, active }: { inbox: Inbox; entry: Entry; input: RowsInput; actions: BubbleActions; active: boolean }) {
  const { item } = entry;
  const { project } = actions;
  const { messageId } = item;
  const bot = useData((d) => d.projects[projectKey(project)]);
  const here = messageId !== undefined && input.items.some((i) => i.id === messageId);
  const page = useToolQuery("chat_history", useMemo(() => ({ projectRef: project, around: messageId ?? "", limit: 2 * BEFORE + 1 }), [project, messageId]), { enabled: messageId !== undefined && !here }).data;
  // As they were when it opened: answering another one meanwhile moves nothing here.
  const [others] = useState(() => new Set([...inbox.now().entries.values()].flatMap((e) => (e.state === "waiting" && e.id !== entry.id && e.item.messageId !== undefined && e.item.messageId !== messageId ? [e.item.messageId] : []))));
  const items = useMemo(
    () => (messageId === undefined ? [] : about(here ? input.items : (page?.messages.map(pageItem) ?? []), messageId, item.text, others)),
    [here, input, page, messageId, item.text, others],
  );
  // An approval and a screen are drawn as the chat draws them, last.
  const card = item.kind === "card" ? (items.find((i) => i.id === messageId)?.message?.item ?? item.message?.item) : undefined;
  const screen = useSessions(project).find((x) => x.id === item.sessionId)?.id;
  const own = card !== undefined || screen !== undefined;
  const only = askKey(messageId ?? "", item.part);
  const rows = useMemo(
    () => prepareRows(undefined, { items: own ? items.filter((i) => i.id !== messageId) : items, hasOlder: false, loadingOlder: false, me: input.me, names: input.names, nowMs: input.nowMs }).rows.filter((r) => r.kind !== "top" && r.kind !== "wake" && r.kind !== "starters"),
    [items, own, messageId, input.me, input.names, input.nowMs],
  );
  const inside = useMemo((): BubbleActions => ({ ...actions, inbox: { only }, reply: focusBox, shown: undefined }), [actions, only]);
  const block = items.find((i) => i.id === messageId)?.message?.parts?.[item.part ?? 0]?.block;
  const reply = useOf(inbox, useCallback((i) => i.replyTo(only), [only]));
  const state: CardState =
    entry.state === "waiting"
      ? { takes: actions.closed !== true }
      : { takes: false, held: entry.state === "held" && entry.said?.by === undefined, said: entry.said ?? (reply === undefined ? { text: "" } : { text: reply.text, files: reply.attachments }) };

  // It opens at its end, on the question, and stays there as more is said about it, unless the reader went up.
  const box = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  useLayoutEffect(() => {
    if (atEnd.current && box.current !== null) box.current.scrollTop = box.current.scrollHeight;
  }, [rows, entry]);

  const ask = item.kind === "question";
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
            {rows.map((r) => (
              <RowView key={r.key} row={r} project={project} mineLatest={false} enter={undefined} active={active} onLoadOlder={none} onLoadNewer={none} />
            ))}
            {card === undefined && screen === undefined ? null : (
              <div data-own="">
                {card === undefined ? null : (
                  <div className={v.message}>
                    <InlineChatItem item={card} face={bot === undefined ? null : <ProjectAvatar project={bot} size={20} />} />
                  </div>
                )}
                {screen === undefined ? null : <ScreenCard project={project} sessionId={screen} />}
              </div>
            )}
            <div className={cx(v.message, s.last)}>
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

