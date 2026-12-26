// The sidebar's projects, from the data layer: your pinned ones first, then the rest by their newest line, newest first
// (pins.ts), the ones in your sections after the ones in none (sections.ts), archived ones left out unless a card in one
// waits on you, which the app icon's number counts: the project list
// (needs-you and agents at work), the open requests (what a lead waits on you for), Status's rows (what is blocked),
// each chat's newest line (latest.ts) and what you last saw in each chat. Offline, the projects
// held from before, with their marks as last known (the open requests the store keeps).
import { useEffect, useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import { chatItems, emptyChat } from "../../src/data/chat";
import { hubKey, useData, useDataLayer, useToolQuery } from "../../src/data/react";
import { selectShownProjects } from "../../src/data/selectors";
import { cardOpen } from "../../../shared/chatUnseen";
import { blockOf, type Block } from "../../../shared/rowLine";
import { waitingOn } from "../chat/attentionModel";
import { hideWait, useHiddenWaits } from "../chat/hiddenWait";
import { sidebarOrder } from "../projects/model";
import { projectId, toSidebar, type SidebarProject } from "./model";
import type { ProjectKey } from "./routes";
import { usePersonNames } from "../admin/names";
import { useHubRole, useSettledAdministers } from "../admin/role";
import { useFollowLatest, useLatest } from "./latest";
import { arranged, usePins } from "./pins";
import { useChatReads, useMarkedUnread } from "./reads";
import { useSections } from "./sections";

const OPEN_REQUESTS = { state: "open", limit: 100 } as const;
const ALL = {} as const;

export const useSidebarProjects = (open: ProjectKey | null): ReadonlyArray<SidebarProject> | undefined => {
  const rows = useData(selectShownProjects);
  const read = useToolQuery("requests_list", OPEN_REQUESTS).data?.requests;
  // Held rows count the requests as last read; a live row waits for this connection's own read.
  const held = useData((s) => (s.fresh ? undefined : s.openRequests));
  const requests = read ?? held;
  const status = useToolQuery("status_get", ALL).data?.rows;
  const layer = useDataLayer();
  const { hub } = layer;
  const live = useData((s) => s.fresh && s.hub.phase === "live");
  useFollowLatest(layer, rows, live);
  const latest = useLatest(hub);
  const chats = useData((s) => s.chatStates);
  const lastAt = useMemo(() => Object.fromEntries(Object.entries(chats).map(([k, c]) => [k, c.lastMessageAt])), [chats]);
  const openKey = open === null ? null : projectId(open);
  const seen = useChatReads(rows, openKey);
  const unread = useMarkedUnread();
  const blocked = useMemo(() => {
    if (status === undefined) return undefined;
    const blocks = new Map<string, Block>();
    for (const row of status) {
      const block = blockOf(row);
      if (block !== undefined) blocks.set(projectId(row.projectRef), block);
    }
    return blocks;
  }, [status]);
  // Your pinned ones on top, in your order (pins.ts).
  const pins = usePins();
  // Then the ones in none of your sections, then each section's (sections.ts).
  const sections = useSections();
  const me = useHubRole().me?.personId;
  const admin = useSettledAdministers();
  const hidden = useHiddenWaits();
  const dismissed = useMemo(() => Object.keys(chats).filter((key) => hidden[hubKey(hub, key)] !== undefined), [chats, hidden, hub]);
  const histories = useData(useShallow((s) => Object.fromEntries(dismissed.map((key) => [key, s.chats[key]?.messages]))));
  const hiddenReplies = useMemo(() => {
    const keys = new Set<string>();
    for (const key of dismissed) {
      const mark = hidden[hubKey(hub, key)];
      const messages = histories[key];
      const state = chats[key];
      if (!mark || !state?.needsYou || messages === undefined || state.lastSeq > (messages.at(-1)?.seq ?? 0)) continue;
      const items = chatItems({ ...emptyChat, messages }, []);
      const waiting = waitingOn(items, { older: false, open: state.openItems }, 0, undefined, me);
      const coversSinceDismissal = mark.through > 0 && (messages[0]?.seq ?? Infinity) <= mark.through + 1;
      if (waiting?.question === mark.message || (waiting === undefined && coversSinceDismissal)) keys.add(key);
    }
    return keys;
  }, [dismissed, hidden, histories, chats, hub, me]);
  useEffect(() => {
    for (const key of hiddenReplies) {
      const chat = hubKey(hub, key);
      const mark = hidden[chat];
      const lastSeq = chats[key]?.lastSeq;
      if (mark && lastSeq !== undefined && lastSeq > mark.through) hideWait(chat, mark.message, lastSeq);
    }
  }, [hiddenReplies, chats, hidden, hub]);
  const names = usePersonNames();
  return useMemo(() => {
    const shown = toSidebar(rows, { requests, blocked, admin, seen, unread, open, latest, lastAt, pins, sections, me, names, hiddenReplies });
    return shown === undefined
      ? undefined
      : arranged(
          sidebarOrder(shown, (p) => cardOpen(chats[p.key], me)),
          pins,
          undefined,
          sections?.map((s) => s.id),
        );
  }, [rows, requests, blocked, admin, seen, unread, open, latest, lastAt, pins, sections, me, names, hiddenReplies, chats]);
};

