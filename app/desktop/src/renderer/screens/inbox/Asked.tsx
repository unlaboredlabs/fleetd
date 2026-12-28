// A question where it was asked, in the chat: the words before it as the bubble they are, and the question itself as its
// card, which takes the answer and keeps it. In a question's own view its card stands last instead (ItemView).
import { useCallback, type ReactNode } from "react";
import type { InboxItem } from "../../../shared/contracts";
import { questionTail } from "../../../shared/chatQuestions";
import type { ChatItem } from "../../src/data/chat";
import { useBubbleActions } from "../chat/actions";
import type { Bubble } from "../chat/bubbles";
import type { ProjectRef } from "../chat/slots";
import { Card, YES_NO, type CardState } from "./Card";
import { askKey, type Said } from "./inbox";
import { useInbox, useOf } from "./use";
import s from "./inbox.module.css";

export interface AskedProps {
  readonly item: ChatItem;
  readonly bubble: Bubble;
  readonly only?: string | undefined;
  /** What the chat says it was answered with, as without the inbox. */
  readonly answered?: string | undefined;
  readonly line: (bubble: Bubble, ends?: boolean) => ReactNode;
}

export function Asked(props: AskedProps) {
  const project = useBubbleActions()?.project;
  return project === undefined ? props.line(props.bubble) : <AskedIn {...props} project={project} />;
}

/** The words over the question in its bubble. */
const over = (text: string, question: string): string => {
  const words = text.trimEnd();
  return words.endsWith(question) ? words.slice(0, -question.length).trimEnd() : "";
};

function AskedIn({ item, bubble, only, answered, line, project }: AskedProps & { project: ProjectRef }) {
  const inbox = useInbox(project);
  const part = Number(bubble.key);
  const key = askKey(item.id, part);
  const me = useBubbleActions()?.me;
  const closed = useBubbleActions()?.closed === true;
  const entry = useOf(inbox, useCallback((i) => i.entryOf(item.id, part), [item.id, part]));
  const reply = useOf(inbox, useCallback((i) => i.replyTo(key), [key]));
  const loaded = useOf(inbox, useCallback((i) => i.now().loaded, []));
  const asks = bubble.kind === "block" && bubble.block.kind === "ask" ? bubble.block : undefined;
  const meta = item.message?.parts?.[part];
  const question = entry?.item.text ?? asks?.question ?? questionTail(bubble.text) ?? bubble.text.trim();
  const before = asks === undefined ? over(bubble.text, question) : "";
  const above = before === "" ? null : line({ ...bubble, text: before }, true);
  if (only !== undefined) return only === key ? above : asks === undefined ? line(bubble) : null;

  const state = ((): CardState | undefined => {
    if (entry?.state === "waiting") return { takes: !closed };
    if (entry?.state === "held") return { takes: false, held: !closed && entry.said?.by === undefined, said: entry.said };
    if (reply !== undefined) {
      const by = reply.message?.person;
      const said: Said = { text: reply.text, files: reply.attachments, by: by === undefined || by.personId === me ? undefined : by };
      return { takes: false, said };
    }
    if (entry?.said !== undefined) return { takes: false, said: entry.said };
    if (meta?.dismissed === true && (asks === undefined || meta.dismissedSeq !== undefined)) return { takes: false, said: { dismiss: true } };
    if (asks === undefined) return undefined;
    if (answered !== undefined) return { takes: false, said: { text: answered.replace(/^You answered: /, "") } };
    // The same card from the first frame on, its answers there once the list is.
    return loaded ? undefined : { takes: false };
  })();
  if (state === undefined) return line(bubble);
  const job = entry?.item.job ?? meta?.job;
  const known: InboxItem = entry?.item ?? {
    id: key,
    kind: "question",
    at: item.at,
    text: question,
    messageId: item.id,
    part,
    ...(job === undefined ? {} : { job }),
  };
  return (
    <>
      {above}
      <Card
        inbox={inbox}
        id={entry?.id}
        project={project}
        question={question}
        options={entry?.item.options ?? asks?.options ?? (asks === undefined ? [] : YES_NO)}
        state={state}
        inChat
        failed={entry?.failed}
        job={
          job === undefined ? null : (
            <button type="button" className={s.job} onClick={() => inbox.show(known.id, false, known)}>
              {job.title}
            </button>
          )
        }
      />
    </>
  );
}
