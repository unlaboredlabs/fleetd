// A call through Google as the thing it sends: the mail, the invitation, the changed event or the shared file on a
// sheet of its own, with who asks over it. What it says is read in shared/googleAsk.ts, which the phone's card shares.
import { Fragment, useState, type ReactNode } from "react";
import { firstOf, person, sameDay, textStart, type AskField, type AskTime, type GoogleAsk } from "../../../shared/googleAsk";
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

/** Everyone in a list, its start alone while it is long. `strong`: those that stand out; absent, all of them. */
function People({ values, strong }: { values: readonly string[]; strong?: (who: string) => boolean }) {
  const [all, setAll] = useState(false);
  const first = firstOf(values);
  return (
    <>
      {(all ? values : first).map((who, i) => (
        <Fragment key={i}>
          {i === 0 ? null : ", "}
          <span className={strong === undefined || strong(who) ? s.strong : undefined}>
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

function Line({ word, className, children }: { word?: string; className?: string | undefined; children: ReactNode }) {
  return (
    <p className={className}>
      {word === undefined ? null : <span className={s.quiet}>{word} </span>}
      {children}
    </p>
  );
}

/** What a value was, struck, and what it becomes. */
function Turn({ was, now }: { was?: string | undefined; now?: string | undefined }) {
  return (
    <>
      {was === undefined ? null : (
        <del className={s.was}>
          <Long text={was} />
        </del>
      )}
      {was === undefined || now === undefined ? null : " "}
      {now === undefined ? null : (
        <ins className={s.strong}>
          <Long text={now} />
        </ins>
      )}
    </>
  );
}

const find = (ask: GoogleAsk, label: string): AskField | undefined => ask.fields.find((f) => f.label === label);
const first = (f: AskField | undefined): string | undefined => f?.values[0];

function Mail({ ask }: { ask: GoogleAsk }) {
  const subject = first(find(ask, "Subject"));
  const answers = find(ask, "Replies to");
  return (
    <>
      <div className={s.top}>
        <div className={s.lines}>
          <Line word="To" className={s.to}>
            <People values={find(ask, "To")?.values ?? []} />
          </Line>
          {["Cc", "Bcc"].map((word) => {
            const f = find(ask, word);
            return f === undefined ? null : (
              <Line key={word} word={word}>
                <People values={f.values} strong={() => false} />
              </Line>
            );
          })}
          {answers === undefined ? null : (
            <Line {...(first(answers) === undefined ? {} : { word: "Replies to" })}>
              {answers.values.map((v) => (
                <Long key={v} text={v} />
              ))}
              <span className={s.quiet}>
                {answers.from === undefined ? null : (
                  <>
                    {" from "}
                    <Person text={answers.from} />
                  </>
                )}
                {answers.note === undefined ? null : first(answers) === undefined ? answers.note : `. ${answers.note}`}
              </span>
            </Line>
          )}
        </div>
        <ProductMark app="Gmail" />
      </div>
      {subject === undefined ? null : (
        <h4 className={s.title}>
          <Long text={subject} />
        </h4>
      )}
    </>
  );
}

/** The day an event is on, as a calendar's leaf; struck above it, the day it was on. */
function Day({ time, was }: { time: AskTime | undefined; was: AskTime | undefined }) {
  const day = time?.day;
  if (day === undefined) return <ProductMark app="Calendar" large />;
  const old = was?.day === undefined || sameDay(was, time) ? undefined : was.day;
  // The year is the one under it, unless it isn't.
  const year = day.month.slice(-4);
  return (
    <>
      {old === undefined ? null : <del className={s.was}>{`${old.weekday} ${old.day} ${old.month.endsWith(year) ? old.month.slice(0, 3) : old.month}`}</del>}
      <span>{day.month}</span> <span className={s.day}>{day.day}</span> <span>{day.weekday}</span>
    </>
  );
}

function Event({ ask }: { ask: GoogleAsk }) {
  const changes = ask.kind === "change";
  const { was, zone } = ask;
  const event = find(ask, "Event");
  const renamed = find(ask, "New title");
  const title = renamed ?? event ?? find(ask, "Title");
  const moved = find(ask, "New place");
  const place = first(find(ask, "Where")) ?? (moved === undefined ? was?.place : undefined);
  const guests = find(ask, "Guests");
  const calendar = first(find(ask, "Calendar"));
  const time = ask.time ?? was?.time;
  const listed = ask.guests === "new";
  const off = listed ? (was?.guests ?? []).filter((g) => guests?.values.includes(g) !== true) : [];
  return (
    <>
      <div className={s.top}>
        <div className={s.lines}>
          {renamed === undefined || first(event) === undefined ? null : (
            <Line>
              <Turn was={first(event)} />
            </Line>
          )}
          {title === undefined ? null : (
            <h4 className={cx(s.title, first(title) === undefined && s.quiet)}>{first(title) === undefined ? (title === renamed ? "No title" : title.note) : <Long text={first(title) ?? ""} />}</h4>
          )}
          {renamed === undefined || first(event) !== undefined ? null : (
            <Line className={s.quiet}>New title. {event?.note}</Line>
          )}
        </div>
        {time?.day === undefined ? null : <ProductMark app="Calendar" />}
      </div>
      <div className={s.lines}>
        {time === undefined ? null : (
          <Line className={s.to}>
            {ask.time === undefined ? <span className={s.quiet}>{time.words}</span> : <Turn was={was?.time?.words === time.words ? undefined : was?.time?.words} now={time.words} />}
            {zone === undefined ? null : <span className={s.quiet}> {zone}</span>}
          </Line>
        )}
        {find(ask, "New time zone") === undefined ? null : (
          <Line word="New time zone">
            <ins className={s.strong}>{first(find(ask, "New time zone"))}</ins>
          </Line>
        )}
        {place === undefined ? null : (
          <Line className={changes ? s.quiet : undefined}>
            <Long text={place} />
          </Line>
        )}
        {moved === undefined ? null : (
          <Line>
            <Turn was={was?.place} now={first(moved)} />
            {first(moved) === undefined ? <span className={s.quiet}> {was?.place === undefined ? "Place removed" : moved.note}</span> : null}
          </Line>
        )}
        {find(ask, "Video") === undefined ? null : <Line>{first(find(ask, "Video"))}</Line>}
        {guests === undefined || guests.values.length === 0 ? null : (
          <Line word="With">
            <People values={guests.values} {...(changes ? { strong: (g: string) => listed && was?.guests?.includes(g) !== true } : {})} />
          </Line>
        )}
        {off.length === 0 ? (
          guests?.note === undefined ? null : (
            <Line className={s.quiet}>{listed || guests.values.length > 0 ? guests.note : `Guests ${guests.note.slice(0, 1).toLowerCase()}${guests.note.slice(1)}`}</Line>
          )
        ) : (
          <Line word="Takes off">
            <del className={s.was}>
              <People values={off} strong={() => false} />
            </del>
            <span className={s.quiet}> and anyone else</span>
          </Line>
        )}
        {calendar === undefined ? null : (
          <Line word="On calendar">
            <Long text={calendar} />
          </Line>
        )}
        {find(ask, "Notes") === undefined ? null : <Line className={s.quiet}>Notes {find(ask, "Notes")?.note?.toLowerCase()}</Line>}
      </div>
    </>
  );
}

function File({ ask }: { ask: GoogleAsk }) {
  const file = find(ask, "File") ?? find(ask, "Folder");
  return (
    <div className={s.lines}>
      <h4 className={cx(s.title, file?.note !== undefined && s.id)}>
        <Long text={first(file) ?? ""} />
      </h4>
      {file?.note === undefined ? null : <Line className={s.quiet}>{file.note}</Line>}
      <Line word="Gives access to" className={s.to}>
        <People values={find(ask, "With")?.values ?? []} />
        <span className={s.quiet}>, who </span>
        <span className={cx(s.strong, s.whole)}>{first(find(ask, "Access"))?.toLowerCase()}</span>
      </Line>
    </div>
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
  return (
    <div className={s.sheet} data-sent={ask.kind}>
      {mail ? null : <div className={s.leaf}>{ask.kind === "share" ? <ProductMark app="Drive" large /> : <Day time={ask.time ?? ask.was?.time} was={ask.was?.time} />}</div>}
      <div className={s.content}>
        {mail ? <Mail ask={ask} /> : ask.kind === "share" ? <File ask={ask} /> : <Event ask={ask} />}
        {ask.text === undefined ? null : (
          <div className={s.words} role="group" aria-label={ask.text.label}>
            <Long text={ask.text.value} lines />
          </div>
        )}
      </div>
    </div>
  );
}
