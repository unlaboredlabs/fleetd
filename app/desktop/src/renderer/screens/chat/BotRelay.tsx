// A text between two bots' leads (project_message), shown the same way whether sent or received: a compact hairline
// row with both bots' avatars and direction ("Engineering → Project Orvo"), a quiet two-line preview and its time,
// clearly apart from speech bubbles addressed to you. Pressing expands it in place to the full formatted message.
import { ArrowRight, ChevronDown, Pin, PinOff } from "lucide-react";
import { useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { ProjectSummary } from "../../../shared/contracts";
import type { ChatItem } from "../../src/data/chat";
import type { ChatMessage } from "../../src/data/chat-contract";
import { useDataIf } from "../../src/data/react";
import { projectKey } from "../../src/data/store";
import { Avatar, ContextMenu, ContextMenuCopy, ContextMenuItem, ContextMenuSeparator, cx } from "../../ui";
import { ProjectAvatar } from "../projects/ProjectAvatar";
import { useBubbleActions } from "./actions";
import { shortClock } from "./format";
import type { Row } from "./model";
import { plainText } from "./plain";
import { markOf, useShown } from "./shown";
import type { ProjectRef } from "./slots";
import s from "./view.module.css";

/** The bot avatar beside each name in the route header. */
export const RELAY_AVATAR = 16;

const opened = new Set<string>();

/** Whether a chat row is a lead-to-lead text (`project_message`) rather than an agent or integration message. */
export const isBotRelay = (item: Pick<ChatItem, "author" | "message">, history = false): boolean =>
  !history && item.author === "agent" && item.message?.lead !== undefined;

export interface RelayEndpoints {
  readonly from: string;
  readonly to: string;
  /** True when this chat's own lead sent the message (`lead.to` is set). */
  readonly sent: boolean;
}

/** Both ends of a bot-to-bot text: always `from → to`, in both the sender's and the receiver's chat. */
export const relayEndpoints = (m: ChatMessage | undefined, currentTitle?: string): RelayEndpoints => {
  const to = m?.lead?.to;
  if (to !== undefined) {
    return { from: m?.by ?? currentTitle ?? "This bot", to, sent: true };
  }
  return { from: m?.by ?? "Another bot", to: currentTitle ?? "This bot", sent: false };
};

/** Plain one-paragraph preview for the folded row: markdown marks and bullet prefixes out, blank lines collapsed. */
export const relayPreview = (text: string): string =>
  plainText(text)
    .split("\n")
    .map((line) => line.replace(/^\s*(?:[-*+]\s+|\d+[.)]\s+)/u, "").trim())
    .filter((line) => line !== "")
    .join(" ");

/** Two bots and the direction between them: `[avatar] From → [avatar] To`. Shared with bot mentions. */
export function BotRoute({
  from,
  to,
  fromBot,
  toBot,
}: {
  from: string;
  to: string;
  fromBot?: ProjectSummary | undefined;
  toBot?: ProjectSummary | undefined;
}) {
  return (
    <span className={s.relayRoute}>
      <span className={s.relayEnd}>
        {fromBot !== undefined ? <ProjectAvatar project={fromBot} size={RELAY_AVATAR} className={s.relayAvatar} /> : <Avatar name={from} size={RELAY_AVATAR} className={s.relayAvatar} />}
        <span className={s.relayName}>{from}</span>
      </span>
      <ArrowRight className={s.relayArrow} aria-hidden />
      <span className={s.relayEnd}>
        {toBot !== undefined ? <ProjectAvatar project={toBot} size={RELAY_AVATAR} className={s.relayAvatar} /> : <Avatar name={to} size={RELAY_AVATAR} className={s.relayAvatar} />}
        <span className={s.relayName}>{to}</span>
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
  project,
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
  const current = useDataIf((d) => d?.projects[projectKey(project)]);
  const { from, to, sent } = relayEndpoints(item.message, current?.title);
  const fromBot = useDataIf((d) => {
    if (d === undefined) return undefined;
    if (sent && current !== undefined && current.title === from) return current;
    return Object.values(d.projects).find((p) => p.title === from);
  });
  const toBot = useDataIf((d) => {
    if (d === undefined) return undefined;
    if (!sent && current !== undefined) return current;
    return Object.values(d.projects).find((p) => p.title === to);
  });

  const mark = markOf(actions?.shown, item.id, "0") ?? markOf(actions?.shown, item.id);
  const cardRef = useRef<HTMLDivElement>(null);
  const shown = useShown(cardRef, mark);
  const [open, toggle] = useRelayOpen(item.id, mark?.n);

  const preview = relayPreview(previewText);
  const time = shortClock(item.at);
  const words = copyText.trim() !== "";
  const pins = actions?.pins;
  const pinnable = pins !== undefined && item.message !== undefined && item.state === "sent";
  const pinned = pinnable && pins.pinned.has(item.id);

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

  const head = (
    <span className={s.relayHead}>
      <BotRoute from={from} to={to} fromBot={fromBot} toBot={toBot} />
      <span className={s.relayMeta}>
        {time === "" ? null : <span className={s.relayTime}>{time}</span>}
        <ChevronDown className={cx(s.relayChevron, open && s.relayChevronOpen)} aria-hidden />
      </span>
    </span>
  );

  return (
    <div className={cx(s.relayLine, enter.className)} style={enter.style} data-line="">
      <ContextMenu menu={menu} disabled={!words && !pinnable}>
        <div
          ref={cardRef}
          tabIndex={-1}
          onKeyDown={onKeyDown}
          className={cx(s.relay, open && s.relayOpen, shown && s.waited)}
          data-bot-relay={sent ? "to" : "from"}
          data-bubble="relay"
          data-part="0"
        >
          <button
            type="button"
            className={cx(s.relayToggle, open && s.relayToggleOpen)}
            aria-expanded={open}
            aria-label={`${from} to ${to}${time === "" ? "" : `, ${time}`}`}
            onClick={toggle}
          >
            {head}
            {!open && preview !== "" ? <span className={s.relayPreview}>{preview}</span> : null}
          </button>
          {open ? <div className={s.relayBody}>{children}</div> : null}
        </div>
      </ContextMenu>
    </div>
  );
}
