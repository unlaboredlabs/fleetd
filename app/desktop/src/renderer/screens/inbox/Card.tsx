// A question as a card: its words, its answers, and once answered what was said in their place, with Undo while there
// is a way back.
import type { ReactNode } from "react";
import { Button } from "../../ui";
import type { ProjectRef } from "../chat/slots";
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
  /** Beside Dismiss, for what isn't answered in words (a screen's Take over). */
  children?: ReactNode;
}) {
  const { inbox, id, state } = props;
  const act = (how: (id: string) => void) => () => {
    // Meant for the question that stood here a moment ago.
    if (id === undefined || (!props.inChat && !inbox.armed)) return;
    how(id);
    if (!props.inChat) focusBox();
  };
  return (
    <div className={s.card} data-item-card={props.inChat === true ? undefined : ""} data-in-chat={props.inChat || undefined} data-said={state.said !== undefined || undefined}>
      {props.job}
      <div className={s.question}>
        {props.failed === true && state.said === undefined ? <span className={s.dot} role="img" aria-label="Failed" /> : null}
        <div className={s.ask}>
          <Message text={props.question} project={props.project} blocks />
        </div>
      </div>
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
          {props.children}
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

