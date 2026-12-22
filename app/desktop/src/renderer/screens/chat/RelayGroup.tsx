// Texts back to back with one other bot, sent or received (systemLines.ts foldRuns): one quiet centred line, "3 messages
// with [avatar] Shop", in place of a "Message to / Message from" label per text. Pressed, it opens to every text under
// it, each one open as BotRelay draws it; pressed again, it folds back to the one line. Show to one of its texts opens it.
import { useState, type KeyboardEvent, type ReactNode } from "react";
import { cx } from "../../ui";
import { useBubbleActions } from "./actions";
import type { Row } from "./model";
import { BotRelayLabel, openRelays, relayWords, useRelayBot } from "./RelayLabel";
import s from "./view.module.css";

type Text = Extract<Row, { kind: "message" }>;

/** Groups open, by their row's key: it outlives the row as the list unmounts it scrolled away. */
const opened = new Set<string>();

export function RelayGroup({
  row,
  name,
  afterRelay,
  render,
}: {
  row: Extract<Row, { kind: "fold" }>;
  /** The other bot's name. */
  name: string;
  /** The row before is a text with a bot too: the lines stack tightly. */
  afterRelay: boolean;
  /** One text, drawn as it is on its own. */
  render: (text: Text) => ReactNode;
}) {
  const actions = useBubbleActions();
  const bot = useRelayBot(name);
  const texts = row.rows.filter((r): r is Text => r.kind === "message");
  const mark = actions?.shown;
  const marked = mark !== undefined && texts.some((t) => t.item.id === mark.id) ? mark.n : undefined;
  const [state, setState] = useState<{ readonly open: boolean; readonly at: number | undefined }>(() => ({ open: opened.has(row.key), at: undefined }));
  const open = marked !== undefined && state.at !== marked ? true : state.open;
  const toggle = () => {
    const next = !open;
    if (next) {
      opened.add(row.key);
      openRelays(texts.map((t) => t.item.id));
    } else opened.delete(row.key);
    setState({ open: next, at: marked });
  };
  // The chat's arrow keys focus it as any line (keys.ts); Enter or Space then opens or folds it, as BotRelay does.
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      toggle();
    }
  };
  return (
    <div data-entry="relays" data-glide="row">
      <div className={cx(s.message, afterRelay ? s.messageRelay : s.messageRelayHead)}>
        <div className={s.relayLine} data-line="">
          <div tabIndex={-1} onKeyDown={onKeyDown} className={cx(s.relay, open && s.relayOpen)} data-bubble="relays">
            <button
              type="button"
              className={s.relayToggle}
              aria-expanded={open}
              aria-label={`${relayWords(false, texts.length)} ${name}`}
              onClick={toggle}
            >
              <BotRelayLabel to={false} name={name} bot={bot} count={texts.length} />
            </button>
          </div>
        </div>
      </div>
      {open ? texts.map((t) => <div key={t.key}>{render(t)}</div>) : null}
    </div>
  );
}
