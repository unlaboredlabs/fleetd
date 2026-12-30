// A question as a card: its words, its answers, and once answered what was said in their place, with Undo while there
// is a way back.
import type { AttachmentRef } from "../../../shared/contracts";
import type { ReactNode } from "react";
import { Button } from "../../ui";
import type { ProjectRef } from "../chat/slots";
import { FileCard } from "../chat/blocks/FileCard";
import { Message } from "../chat/text";
import type { Inbox, Said } from "./inbox";
import { focusBox } from "./keys";
import { saidWords } from "./words";
import s from "./inbox.module.css";

/** What a question the bot gave no buttons for is answered with, when it asked for a yes or a no. */
export const YES_NO: readonly string[] = ["Approve", "Deny"];

export interface CardState {
  readonly said?: Said | undefined;
  /** It can still be taken back. */
  readonly held?: boolean | undefined;
  /** It takes an answer now. */
  readonly takes: boolean;
}

const actOn = (inbox: Inbox, id: string | undefined, inChat: boolean) => (how: (id: string) => void) => (e: { detail: number }) => {
  // Meant for the question that stood here a moment ago.
  if (id === undefined || (!inChat && e.detail !== 0 && !inbox.armed)) return;
  how(id);
  if (!inChat) focusBox();
};

/** Under an approval or a screen, which has buttons of its own and says itself how it ended: only the way to put it away. */
export function Aside({ inbox, id, state }: { inbox: Inbox; id: string; state: CardState }) {
  const act = actOn(inbox, id, false);
  return (
    <div className={s.aside} data-item-card="">
      {state.said === undefined ? (
        <span data-answers="">
          <Button variant="quiet" size="md" disabled={!state.takes} onClick={act((to) => inbox.dismiss(to))}>
            Dismiss
          </Button>
        </span>
      ) : state.said.dismiss === true ? (
        <>
          <span role="status">{saidWords(state.said)}</span>
          {state.held === true ? (
            <button type="button" className={s.cardUndo} onClick={() => (inbox.undo(id), focusBox())}>
              Undo
            </button>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

export function Card(props: {
  inbox: Inbox;
  /** The item it answers, once the list has it. */
  id: string | undefined;
  project: ProjectRef;
  question: string;
  options: readonly string[];
  state: CardState;
  /** In the chat, among its messages; else alone at the end of the question's own view. */
  inChat?: boolean;
  job?: ReactNode;
  failed?: boolean | undefined;
}) {
  const { inbox, id, state } = props;
  const act = actOn(inbox, id, props.inChat === true);
  const files = state.said?.files;
  return (
    <div className={s.card} data-item-card={props.inChat === true ? undefined : ""} data-in-chat={props.inChat || undefined} data-said={state.said !== undefined || undefined}>
      {props.job}
      <div className={s.question}>
        {props.failed === true ? <span className={s.dot} data-done={state.said !== undefined || undefined} role="img" aria-label="Failed" /> : null}
        <div className={s.ask}>
          <Message text={props.question} project={props.project} blocks />
        </div>
      </div>
      {Array.isArray(files) ? files.map((file: AttachmentRef) => <FileCard key={file.attachmentId} project={props.project} file={file} />) : null}
      {state.said !== undefined ? (
        <div className={s.answer} role="status">
          <span className={s.said} data-quiet={state.said.dismiss === true || undefined}>
            {saidWords(state.said)}
          </span>
          {state.held === true && id !== undefined ? (
            <button type="button" className={s.cardUndo} onClick={() => (inbox.undo(id), props.inChat === true ? undefined : focusBox())}>
              Undo
            </button>
          ) : null}
        </div>
      ) : (
        <div className={s.answers} data-answers="">
          {props.options.map((o) => (
            <Button key={o} variant="secondary" size="md" wrap disabled={!state.takes} onClick={act((to) => inbox.answer(to, { text: o }))}>
              {o}
            </Button>
          ))}
          <Button variant="quiet" size="md" disabled={!state.takes} onClick={act((to) => inbox.dismiss(to))}>
            Dismiss
          </Button>
        </div>
      )}
    </div>
  );
}

