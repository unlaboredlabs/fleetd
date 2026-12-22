// What a call through Google sends, as its approval card shows it: who gets it, then the text as it will read. What it
// says is read in shared/googleAsk.ts, which the phone's card shares.
import { Fragment, useState } from "react";
import { firstOf, textStart, type AskField, type GoogleAsk } from "../../../shared/googleAsk";
import { cx, Text } from "../../ui";
import { Exact } from "./Exact";
import s from "./InlineChatItem.module.css";

/** Opens the rest of a value in its place, and closes it again: it stays there, so focus does too. */
function More({ all, more, onClick }: { all: boolean; more: string; onClick: () => void }) {
  return (
    <button type="button" className={s.more} aria-expanded={all} onClick={onClick}>
      <Text size="sm" tone="inherit">
        {all ? "Show less" : more}
      </Text>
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
          {all ? " " : "\u00a0… "}
          <More all={all} more="Show all" onClick={() => setAll(!all)} />
        </>
      )}
    </>
  );
}

function Values({ field: f }: { field: AskField }) {
  const [all, setAll] = useState(false);
  const first = firstOf(f.values);
  const shown = all ? f.values : first;
  return (
    <>
      {shown.map((value, i) => (
        <Fragment key={i}>
          {i === 0 ? null : ", "}
          <Long text={value} />
        </Fragment>
      ))}
      {first.length === f.values.length ? null : (
        <>
          {" "}
          <More all={all} more={`and ${String(f.values.length - first.length)} more`} onClick={() => setAll(!all)} />
        </>
      )}
      {f.from === undefined ? null : (
        <Text size="sm" tone="quiet" className={cx(s.askNote)}>
          from <Exact text={f.from} />
        </Text>
      )}
      {f.missing === undefined ? null : (
        <Text size="sm" tone="quiet" className={cx(f.values.length > 0 && s.askNote)}>
          {f.missing}
        </Text>
      )}
    </>
  );
}

export function GoogleAskDetail({ ask }: { ask: GoogleAsk }) {
  return (
    <div className={s.ask} data-sent="">
      <dl className={s.askFields}>
        {ask.fields.map((f) => (
          <Fragment key={f.label}>
            <dt>
              <Text size="sm" tone="quiet">
                {f.label}
              </Text>
            </dt>
            <dd>
              <Text size="sm">
                <Values field={f} />
              </Text>
            </dd>
          </Fragment>
        ))}
      </dl>
      {ask.text === undefined ? null : (
        <div className={s.askText} role="group" aria-label={ask.text.label}>
          <Text size="sm">
            <Long text={ask.text.value} lines />
          </Text>
        </div>
      )}
    </div>
  );
}
