// Where a screen waiting on you stands in the bot's chat (screens.ts says what its card says): one card each, while it
// is live and its agent asks for you, where this ask began, after the last message before it (a new ask after you
// handed it back begins anew, under the latest messages). Its agent waits until you hand it back, so it keeps its card
// once you took it over, your way back in. Only those, and one that ended while it asked, before you took it over, until
// you ask its agent again from its card: a screen at work is no news for the chat, nor one that no longer needs you
// (handed back, ended otherwise), but for one that stopped needing you while the chat was
// open, whose card stays in its place until the chat is opened again; the live ones are in the pill over the composer
// (ScreensPill.tsx), and all of them on their agent and the Screens page (decision chat.screens-out-of-chat), old chats'
// too, as the rows are drawn from the hub's screens, not the chat's history. Read from the hub's own rows
// (browser_sessions), so the first chat loads none of the screens' views: the card and the pill come as they are needed
// (ScreenCard.tsx, ScreensPill.tsx).
import { useMemo, useState } from "react";
import type { BrowserSession as HubSession } from "../../../shared/contracts";
import type { ChatItem } from "../../src/data/chat";
import { useData, useToolQuery } from "../../src/data/react";
import type { ProjectKey } from "../shell/routes";
import type { Row } from "./model";

/** A screen as the rows need it: when it asked for you. */
export interface ScreenTime {
  readonly id: string;
  readonly at: string;
}

const msOf = (iso: string): number => {
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? 0 : ms;
};

const itemOf = (r: Row): ChatItem | undefined => (r.kind === "message" || r.kind === "event" || r.kind === "inline" ? r.item : undefined);

/**
 * The rows with each screen's card where it asked (`at`): before the lines (a day, a pause's time, "New") over the first
 * message after it. One that asked before the oldest message loaded waits for its page, unless there are no older
 * ones. One that asked after the newest message stands at the end, where the reply will come: the screen waiting on you
 * shows there, not only the lead's dots. A window far back (`newer`) has no end of its own: those wait.
 */
export const withScreens = (rows: readonly Row[], screens: readonly ScreenTime[], at: { readonly hasOlder: boolean; readonly newer: boolean }): readonly Row[] => {
  if (screens.length === 0) return rows;
  // One card per screen, each row's key its own: a screen listed twice would give two rows one key.
  const byTime = screens.filter((s, i) => screens.findIndex((x) => x.id === s.id) === i).toSorted((a, b) => msOf(a.at) - msOf(b.at));
  // Each row's next message: its own, or the one a day line or the unread bar stands over.
  const ahead: (ChatItem | undefined)[] = [];
  let after: ChatItem | undefined;
  for (const row of rows.toReversed()) {
    after = itemOf(row) ?? after;
    ahead.push(after);
  }
  ahead.reverse();
  const first = rows.map(itemOf).find((item) => item !== undefined);
  const screenRow = (s: ScreenTime): Row => ({ kind: "screen", key: `screen:${s.id}`, sessionId: s.id });
  const out: Row[] = [];
  let next = 0;
  rows.forEach((row, i) => {
    const item = ahead[i];
    for (let s = byTime[next]; item !== undefined && s !== undefined && msOf(s.at) < msOf(item.at); s = byTime[next]) {
      // Before the oldest message loaded: it may belong further back, on a page not read yet.
      if (item !== first || !at.hasOlder) out.push(screenRow(s));
      next += 1;
    }
    // A window's last row reads its next page: what opened after it belongs there.
    if (row.kind === "bottom") next = byTime.length;
    out.push(row);
  });
  if (!at.newer) for (const s of byTime.slice(next)) out.push(screenRow(s));
  return out;
};

/** The hub feature that says it serves screens (sessions/hub.ts FEATURE). */
const SESSIONS = "browser_sessions";
const NONE: readonly ScreenTime[] = [];
const NO_ASKS: ReadonlySet<string> = new Set();

/**
 * A row asks for you while it is live and its agent waits: from its ask until you hand the screen back, taken over or
 * not (the hub drops `takeoverReason` once a person has it, and keeps `asked`); or it
 * ended while it asked, before you took it over, and you haven't asked its agent again yet (its card's Ask again).
 */
const asks = (row: HubSession): boolean =>
  row.state === "live"
    ? row.control === "human" ? row.asked !== undefined && row.openedBy === undefined : row.control !== "handing_back" && row.takeoverReason !== undefined
    : row.endedAsking !== undefined && row.endedAsking.askedAgain === undefined;

const askedAt = (r: HubSession): string => r.asked?.at ?? r.startedAt;
/** One ask of one screen: a new ask of the same screen is another. */
const askOf = (r: HubSession): string => `${r.sessionId} ${askedAt(r)}`;

/**
 * The screens with a card in the chat: those asking for you now, or that ended while they asked, where this ask began
 * (contracts `asked`); from a hub that doesn't say when, where they opened. And those of `held`, asks seen in this chat
 * while it is open: their cards stay where they were, quiet, so nothing around them moves.
 */
export const chatScreens = (rows: readonly HubSession[], held: ReadonlySet<string> = NO_ASKS): readonly ScreenTime[] => rows.flatMap((r) => (asks(r) || held.has(askOf(r)) ? [{ id: r.sessionId, at: askedAt(r) }] : []));

const QUIET = { times: NONE, live: 0 } as const;

/** The bot's screens with a card in the chat, and how many are live, for the pill over the composer. */
export function useScreenTimes(project: ProjectKey): { readonly times: readonly ScreenTime[]; readonly live: number } {
  const on = useData((st) => st.features.includes(SESSIONS));
  const rows = useToolQuery(SESSIONS, { projectRef: { machineId: project.machineId, projectId: project.projectId } }, { enabled: on }).data?.sessions;
  // The asks this chat has shown, added to as they come; another chat, or this one opened again, starts with none.
  const chat = `${project.machineId}/${project.projectId}`;
  const [seen, setSeen] = useState({ chat, asks: NO_ASKS });
  const held = seen.chat === chat ? seen.asks : NO_ASKS;
  const fresh = rows?.filter((r) => asks(r) && !held.has(askOf(r))) ?? [];
  if (fresh.length > 0) setSeen({ chat, asks: new Set([...held, ...fresh.map(askOf)]) });
  return useMemo(() => (rows === undefined ? QUIET : { times: chatScreens(rows, held), live: rows.filter((r) => r.state === "live").length }), [rows, held]);
}
