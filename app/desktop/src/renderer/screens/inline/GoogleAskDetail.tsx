// A call through Google as the thing it sends: the mail, the invitation, the changed event or the shared file on a
// sheet of its own, with who asks over it. What it says is read in shared/googleAsk.ts, which the phone's card shares.
import { Fragment, useState, type ReactNode } from "react";
import { askSheet, firstOf, person, textStart, type AskLine, type AskPiece, type AskSheet, type GoogleAsk } from "../../../shared/googleAsk";
import { GOOGLE_PRODUCT_MARKS } from "../../../shared/googleMarks";
import { cx } from "../../ui";
import { Exact, marks } from "./Exact";
import s from "./GoogleAsk.module.css";

/** Google's own mark for what it goes through. An image: each one's gradients are its own, however many show. */
function ProductMark({ app, large = false }: { app: GoogleAsk["app"]; large?: boolean }) {
  return <img className={large ? s.markLarge : s.mark} src={`data:image/svg+xml,${encodeURIComponent(GOOGLE_PRODUCT_MARKS[app])}`} alt={app === "Gmail" ? app : `Google ${app}`} draggable={false} />;
}

/** Opens the rest of a value in its place, and closes it again: it stays there, so focus does too. */
function More({ all, more, onClick }: { all: boolean; more: string; onClick: () => void }) {
  return (
    <button type="button" className={s.more} aria-expanded={all} onClick={onClick}>
      {all ? "Show less" : more}
    </button>
  );
}

/** One text as written, its start alone while it is long. */
function Long({ text, lines = false }: { text: string; lines?: boolean }) {
  const [all, setAll] = useState(false);
  const start = textStart(text);
  return (
    <>
      <Exact text={all ? text : (start ?? text)} lines={lines} />
      {start === undefined ? null : (
        <>
          {all ? " " : " … "}
          <More all={all} more="Show all" onClick={() => setAll(!all)} />
        </>
      )}
    </>
  );
}

/** Someone, by name with the address beside it, or by the address alone. */
function Person({ text }: { text: string }) {
  const { name, address } = person(text);
  if (name === undefined) return <Long text={address} />;
  return (
    <>
      <Long text={name} />{" "}
      <span className={s.quiet}>
        <Long text={address} />
      </span>
    </>
  );
}

/** Everyone in a list, its start alone while it is long. */
function People({ values, strong = values }: { values: readonly string[]; strong?: readonly string[] | undefined }) {
  const [all, setAll] = useState(false);
  const first = firstOf(values);
  return (
    <>
      {(all ? values : first).map((who, i) => (
        <Fragment key={i}>
          {i === 0 ? null : ", "}
          <span className={strong.includes(who) ? s.strong : undefined}>
            <Person text={who} />
          </span>
        </Fragment>
      ))}
      {first.length === values.length ? null : (
        <>
          {" "}
          <More all={all} more={`and ${String(values.length - first.length)} more`} onClick={() => setAll(!all)} />
        </>
      )}
    </>
  );
}

const PIECE = { old: "del", new: "ins", quiet: "span", strong: "span" } as const;

function Piece({ piece: p }: { piece: AskPiece }) {
  const text = p.own ?? (p.who === true ? <Person text={p.text} /> : <Long text={p.text} />);
  if (p.as === undefined) return text;
  const As = PIECE[p.as];
  return <As className={s[p.as]}>{text}</As>;
}

function Line({ line: l }: { line: AskLine }) {
  const people = l.people === undefined ? null : <People values={l.people} strong={l.old === true ? [] : l.strong} />;
  return (
    <p className={l.large === true ? s.large : undefined}>
      {l.word === undefined ? null : <span className={s.quiet}>{l.word} </span>}
      {l.old === true ? <del className={s.old}>{people}</del> : people}
      {l.pieces?.map((p, i) => <Piece key={i} piece={p} />)}
    </p>
  );
}

function Lines({ lines }: { lines: readonly AskLine[] }) {
  return lines.map((l, i) => <Line key={i} line={l} />);
}

function Title({ title }: { title: NonNullable<AskSheet["title"]> }) {
  return (
    <h4 className={cx(s.title, title.as !== undefined && s[title.as])}>
      <Long text={title.text} />
    </h4>
  );
}

/** The day an event is on, as a calendar's leaf; struck above it, the day it was on. */
function Day({ sheet, day }: { sheet: AskSheet; day: NonNullable<AskSheet["day"]> }) {
  return (
    <>
      {sheet.oldDay === undefined ? null : <del className={s.old}>{sheet.oldDay}</del>}
      <span>{day.month}</span> <span className={s.day}>{day.day}</span> <span>{day.weekday}</span>
    </>
  );
}

/** Who asks, for what, and the Google account it goes out from. */
export function GoogleAskHead({ ask, who, face, answered }: { ask: GoogleAsk; who: string; face: ReactNode; answered: boolean }) {
  return (
    <div className={s.head}>
      {face}
      <p>
        <span className={s.who}>{marks(who)}</span> {answered ? "asked" : "wants"} to {ask.wants}
        {ask.account === undefined ? null : (
          <>
            {` ${ask.account.how} `}
            <span className={s.account}>
              <Exact text={ask.account.address} ltr />
            </span>
          </>
        )}
      </p>
    </div>
  );
}

export function GoogleAskDetail({ ask }: { ask: GoogleAsk }) {
  const mail = ask.kind === "mail" || ask.kind === "reply";
  const sheet = askSheet(ask);
  const title = sheet.title === undefined ? null : <Title title={sheet.title} />;
  return (
    <div className={s.sheet} data-sent={ask.kind}>
      {mail ? null : <div className={s.leaf}>{sheet.day === undefined ? <ProductMark app={ask.app} large /> : <Day sheet={sheet} day={sheet.day} />}</div>}
      <div className={s.content}>
        <div className={s.top}>
          <div className={s.lines}>
            <Lines lines={sheet.above} />
            {mail ? null : title}
          </div>
          {mail || sheet.day !== undefined ? <ProductMark app={ask.app} /> : null}
        </div>
        {mail ? title : null}
        {sheet.lines.length === 0 ? null : (
          <div className={s.lines}>
            <Lines lines={sheet.lines} />
          </div>
        )}
        {ask.text === undefined ? null : (
          <div className={s.words} role="group" aria-label={ask.text.label}>
            <Long text={ask.text.value} lines />
          </div>
        )}
      </div>
    </div>
  );
}
