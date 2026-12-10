// A text between two bots' leads (project_message), shown the same quiet way whether sent or received: just the
// centred quiet label ("Message to [avatar] Shop" or "Message from [avatar] Shop"), clearly apart from speech bubbles
// addressed to you. Pressing expands it in place to the full formatted message in a soft quiet block; pressing again
// folds it back to the label. Texts back to back with the same bot show as one line until opened (RelayGroup.tsx).
import { Pin, PinOff } from "lucide-react";
import { useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { ProjectSummary } from "../../../shared/contracts";
import { useDataIf } from "../../src/data/react";
import { Avatar, ContextMenu, ContextMenuCopy, ContextMenuItem, ContextMenuSeparator, cx } from "../../ui";
import { ProjectAvatar } from "../projects/ProjectAvatar";
import { useBubbleActions } from "./actions";
import { fromOf } from "./FromLabel";
import { isBotRelay, type Row } from "./model";
export { isBotRelay };
import { plainText } from "./plain";
import { markOf, useShown } from "./shown";
import type { ProjectRef } from "./slots";
import s from "./view.module.css";

/** The bot avatar beside the name in the label: matches FromLabel's 16 px. */
export const RELAY_AVATAR = 16;

const opened = new Set<string>();

/** Show these texts opened when they next mount: a group of them was just opened, to read them all. */
export const openRelays = (ids: readonly string[]): void => {
  for (const id of ids) opened.add(id);
};

/** The other bot by its title, when this hub has it: its avatar. */
export const useRelayBot = (name: string): ProjectSummary | undefined =>
  useDataIf((d) => (d === undefined ? undefined : Object.values(d.projects).find((p) => p.title === name)));

/**
 * The quiet centred label: "Message to [avatar] Name" or "Message from [avatar] Name". Shared with bot mentions.
 * `count`: a group of texts with the bot, "3 messages with [avatar] Name".
 */
export function BotRelayLabel({
  to,
  name,
  bot,
  count,
}: {
  to: boolean;
  name: string;
  bot?: ProjectSummary | undefined;
  count?: number | undefined;
}) {
  return (
    <span className={s.relayLabel}>
      <span>{relayWords(to, count)}</span>
      <span className={s.fromWho}>
        {bot !== undefined ? <ProjectAvatar project={bot} size={RELAY_AVATAR} className={s.fromAvatar} /> : <Avatar name={name} size={RELAY_AVATAR} className={s.fromAvatar} />}
        <span className={s.fromName}>{name}</span>
      </span>
    </span>
  );
}

/** The label's words before the bot's name. */
export const relayWords = (to: boolean, count?: number): string =>
  count !== undefined ? `${String(count)} messages with` : to ? "Message to" : "Message from";

/** Expanded state that survives virtual-list unmount/remount, and opens when Show jumps to the message. */
function useRelayOpen(id: string, jumpSeq: number | undefined): [boolean, () => void] {
  const [state, setState] = useState<{ readonly open: boolean; readonly at: number | undefined }>(() => ({
    open: opened.has(id),
    at: undefined,
  }));
  const open = jumpSeq !== undefined && state.at !== jumpSeq ? true : state.open;
  const toggle = () => {
    const next = !open;
    if (next) opened.add(id);
    else opened.delete(id);
    setState({ open: next, at: jumpSeq });
  };
  return [open, toggle];
}

export function BotRelay({
  row,
  enter,
  copyText,
  children,
}: {
  row: Extract<Row, { kind: "message" }>;
  project: ProjectRef;
  enter: { className?: string | undefined; style?: React.CSSProperties | undefined };
  copyText: string;
  /** Full formatted message content shown when expanded. */
  children: ReactNode;
}) {
  const item = row.item;
  const actions = useBubbleActions();
  const { name, to } = fromOf(item.message);
  const bot = useRelayBot(name);

  const mark = markOf(actions?.shown, item.id, "0") ?? markOf(actions?.shown, item.id);
  const cardRef = useRef<HTMLDivElement>(null);
  const shown = useShown(cardRef, mark);
  const [open, toggle] = useRelayOpen(item.id, mark?.n);

  const words = copyText.trim() !== "";
  const pins = actions?.pins;
  const pinnable = pins !== undefined && item.message !== undefined && item.state === "sent";
  const pinned = pinnable && pins.pinned.has(item.id);
  const heading = `${relayWords(to)} ${name}`;

  const menu = () => (
    <>
      {words ? (
        <>
          <ContextMenuCopy text={plainText(copyText)}>Copy text</ContextMenuCopy>
          <ContextMenuCopy text={copyText.trim()}>Copy as Markdown</ContextMenuCopy>
        </>
      ) : null}
      {pinnable && words ? <ContextMenuSeparator /> : null}
      {pinnable ? (
        <ContextMenuItem icon={pinned ? <PinOff /> : <Pin />} onSelect={() => pins.set(item.id, !pinned)}>
          {pinned ? "Unpin" : "Pin"}
        </ContextMenuItem>
      ) : null}
    </>
  );

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      toggle();
    }
  };

  return (
    <div className={cx(s.relayLine, enter.className)} style={enter.style} data-line="">
      <ContextMenu menu={menu} disabled={!words && !pinnable}>
        <div
          ref={cardRef}
          tabIndex={-1}
          onKeyDown={onKeyDown}
          className={cx(s.relay, open && s.relayOpen, shown && s.waited)}
          data-bot-relay={to ? "to" : "from"}
          data-bubble="relay"
          data-part="0"
        >
          <button
            type="button"
            className={s.relayToggle}
            aria-expanded={open}
            aria-label={heading}
            onClick={toggle}
          >
            <BotRelayLabel to={to} name={name} bot={bot} />
          </button>
          {open ? <div className={s.relayBody}>{children}</div> : null}
        </div>
      </ContextMenu>
    </div>
  );
}
