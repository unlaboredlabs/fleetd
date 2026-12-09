// A text between two bots' leads (project_message), shown the same quiet way whether sent or received: the centred
// quiet label ("Message to [avatar] Shop" or "Message from [avatar] Shop") paired tightly with a muted two-line
// preview beneath it as one borderless unit, clearly apart from speech bubbles addressed to you. Pressing expands it
// in place to the full formatted message in a quiet block.
import { Pin, PinOff } from "lucide-react";
import { useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { ProjectSummary } from "../../../shared/contracts";
import type { ChatItem } from "../../src/data/chat";
import { useDataIf } from "../../src/data/react";
import { Avatar, ContextMenu, ContextMenuCopy, ContextMenuItem, ContextMenuSeparator, cx } from "../../ui";
import { ProjectAvatar } from "../projects/ProjectAvatar";
import { useBubbleActions } from "./actions";
import { fromOf } from "./FromLabel";
import type { Row } from "./model";
import { plainText } from "./plain";
import { markOf, useShown } from "./shown";
import type { ProjectRef } from "./slots";
import s from "./view.module.css";

/** The bot avatar beside the name in the label: matches FromLabel's 16 px. */
export const RELAY_AVATAR = 16;

const opened = new Set<string>();

/** Whether a chat row is a lead-to-lead text (`project_message`) rather than an agent or integration message. */
export const isBotRelay = (item: Pick<ChatItem, "author" | "message">, history = false): boolean =>
  !history && item.author === "agent" && item.message?.lead !== undefined;

/** Plain one-paragraph preview for the folded unit: markdown marks and bullet prefixes out, blank lines collapsed. */
export const relayPreview = (text: string): string =>
  plainText(text)
    .split("\n")
    .map((line) => line.replace(/^\s*(?:[-*+]\s+|\d+[.)]\s+)/u, "").trim())
    .filter((line) => line !== "")
    .join(" ");

/** The quiet centred label: "Message to [avatar] Name" or "Message from [avatar] Name". Shared with bot mentions. */
export function BotRelayLabel({
  to,
  name,
  bot,
}: {
  to: boolean;
  name: string;
  bot?: ProjectSummary | undefined;
}) {
  return (
    <span className={s.relayLabel}>
      <span>{to ? "Message to" : "Message from"}</span>
      <span className={s.fromWho}>
        {bot !== undefined ? <ProjectAvatar project={bot} size={RELAY_AVATAR} className={s.fromAvatar} /> : <Avatar name={name} size={RELAY_AVATAR} className={s.fromAvatar} />}
        <span className={s.fromName}>{name}</span>
      </span>
    </span>
  );
}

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
  previewText,
  copyText,
  children,
}: {
  row: Extract<Row, { kind: "message" }>;
  project: ProjectRef;
  enter: { className?: string | undefined; style?: React.CSSProperties | undefined };
  previewText: string;
  copyText: string;
  /** Full formatted message content shown when expanded. */
  children: ReactNode;
}) {
  const item = row.item;
  const actions = useBubbleActions();
  const { name, to } = fromOf(item.message);
  const bot = useDataIf((d) => (d === undefined ? undefined : Object.values(d.projects).find((p) => p.title === name)));

  const mark = markOf(actions?.shown, item.id, "0") ?? markOf(actions?.shown, item.id);
  const cardRef = useRef<HTMLDivElement>(null);
  const shown = useShown(cardRef, mark);
  const [open, toggle] = useRelayOpen(item.id, mark?.n);

  const preview = relayPreview(previewText);
  const words = copyText.trim() !== "";
  const pins = actions?.pins;
  const pinnable = pins !== undefined && item.message !== undefined && item.state === "sent";
  const pinned = pinnable && pins.pinned.has(item.id);
  const heading = `${to ? "Message to" : "Message from"} ${name}`;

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
            className={cx(s.relayToggle, open && s.relayToggleOpen)}
            aria-expanded={open}
            aria-label={heading}
            onClick={toggle}
          >
            <BotRelayLabel to={to} name={name} bot={bot} />
            {!open && preview !== "" ? <span className={s.relayPreview}>{preview}</span> : null}
          </button>
          {open ? <div className={s.relayBody}>{children}</div> : null}
        </div>
      </ContextMenu>
    </div>
  );
}
