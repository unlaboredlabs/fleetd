// What you have seen in each chat, kept with your other devices, and the number it makes on the app's icon. The marks
// are the hub's (chat_reads_get / _set): the newest message you have seen in each chat, moving forward only,
// and the chats you marked unread by hand (HandMarks.tsx), which stay so until you open one. This app
// keeps its own too (data/seen.ts), so a chat you open is read at once and stays read offline; the two meet here: the
// hub's newer ones are taken over, and this app's newer ones go up, many in one call. A chat neither has a mark for
// starts read, not as a backlog of unread, once the hub has said it has none. The icon's number is the chats with
// something you haven't seen or a card open for you (shared/chatUnseen.ts), the same on your phone. A hub from before
// the marks keeps none: this app's own do, and the icon counts the bots that wait on you, as it did.
import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { countsOnIcon, wroteHere } from "../../../shared/chatUnseen";
import { eventData, type HubEvent, type HubEventOf } from "../../../shared/contracts";
import { lacksTool } from "../../src/data/errors";
import { CallError, type DataLayer } from "../../src/data/queries";
import { hubKey, useData, useDataLayer, useToolQuery } from "../../src/data/react";
import { adoptSeen, markSeen, seenIn, seenKey, seenOf, useSeen, type Seen } from "../../src/data/seen";
import { selectNeedsYouTotal, selectProjectList, type ProjectRow } from "../../src/data/selectors";
import { useHubRole } from "../admin/role";
import { isArchived } from "../projects/model";
import { useHubEvents } from "./hubFeed";
import { projectId } from "./model";
import type { ProjectKey } from "./routes";
import { useSections } from "./sections";
import { HIDDEN_SECTION } from "./sidebarLayout";

const NONE = {} as const;
/** The first chat read goes up at once, and those read within this long of it together at its end. */
const SEND_AFTER_MS = 1_000;
/** The most marks one call takes (chat_reads_set). */
const READS_MAX = 2_000;

// Whether someone is at this window: it shows and has the focus. A message that comes in while they are elsewhere isn't
// seen, though its chat is open, and counts on their phone until they are back. A press or a key says so as well, for
// a window its system never gives the focus.
let here = typeof document !== "undefined" && document.hasFocus();
const watchers = new Set<() => void>();
const say = (now: boolean) => () => {
  if (here === now) return;
  here = now;
  for (const w of watchers) w();
};
if (typeof window !== "undefined") {
  for (const type of ["focus", "pointerdown", "keydown"] as const) window.addEventListener(type, say(true), { capture: true, passive: true });
  // The focus has left the window by the next task, or moved to an iframe in it, which still counts.
  window.addEventListener("blur", () => void window.setTimeout(() => say(document.hasFocus())(), 0));
  document.addEventListener("visibilitychange", () => {
    for (const w of watchers) w();
  });
}
const subscribe = (w: () => void) => {
  watchers.add(w);
  return () => watchers.delete(w);
};
export const useHere = (): boolean => useSyncExternalStore(subscribe, () => here && document.visibilityState === "visible");

/** What the hub is known to hold of each chat, by project key: its answers, and what it took from here since. */
const known = new WeakMap<DataLayer, Map<string, number>>();
const knownOf = (layer: DataLayer): Map<string, number> => {
  const held = known.get(layer) ?? new Map<string, number>();
  known.set(layer, held);
  return held;
};

/** The hub's marks as last read: undefined until it answers, null when it keeps none (from before the marks). */
export const useHubReads = () => {
  const { data, error } = useToolQuery("chat_reads_get", NONE);
  return data !== undefined ? data.reads : error instanceof CallError && lacksTool(error.error) ? null : undefined;
};

/** The chats you marked unread by hand, on any device, by project key. */
export const useMarkedUnread = (): ReadonlySet<string> => {
  const reads = useHubReads();
  return useMemo(() => new Set(reads?.flatMap((r) => (r.unread === true ? [projectId(r.projectRef)] : []))), [reads]);
};

/**
 * This hub's marks by project key, once they have met the hub's: `rows`' open chat is seen as it grows while someone is
 * at the window, and what you wrote on another device is read here.
 */
export const useChatReads = (rows: readonly ProjectRow[] | undefined, openKey: string | null): Seen => {
  const layer = useDataLayer();
  const { hub, store } = layer;
  const all = useSeen();
  const me = useData((s) => s.me);
  // The person as this connection's hub names them, not only as the last one did: marks are theirs alone.
  const role = useHubRole();
  const sure = !role.pending && role.me?.personId === me;
  const seen = useMemo(
    () =>
      Object.fromEntries(
        (rows ?? []).flatMap((r) => {
          const seq = seenIn(all, me, hubKey(hub, r.key));
          return seq === undefined ? [] : [[r.key, seq]];
        }),
      ),
    [rows, all, hub, me],
  );
  const live = useData((s) => s.fresh && s.hub.phase === "live");
  const atWindow = useHere();
  const reads = useHubReads();
  const marked = useMarkedUnread();
  useEffect(() => {
    if (sure && me !== undefined) adoptSeen(hub, me);
  }, [sure, hub, me]);
  useEffect(() => {
    if (reads === undefined || reads === null || !sure) return;
    const held = knownOf(layer);
    for (const r of reads) held.set(projectId(r.projectRef), r.seq);
    markSeen(Object.fromEntries(reads.map((r) => [seenKey(me, hubKey(hub, projectId(r.projectRef))), r.seq])));
  }, [reads, layer, hub, me, sure]);
  useEffect(() => {
    if (rows === undefined) return;
    const marks: Record<string, number> = {};
    for (const r of rows) {
      if (r.lastSeq === undefined) continue;
      const first = live && sure && reads !== undefined && seenOf(me, hubKey(hub, r.key)) === undefined;
      if ((r.key === openKey && atWindow) || first) marks[seenKey(me, hubKey(hub, r.key))] = r.lastSeq;
    }
    markSeen(marks);
  }, [rows, openKey, seen, hub, me, sure, live, reads, atWindow]);

  // This app's newer marks go up at once, then once a second at most while a chat is read as it streams; what waits for
  // its second goes as the page does. One the hub didn't take is sent again with the next, or once it is back.
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const sentAt = useRef(-Infinity);
  const syncs = live && sure && reads !== undefined && reads !== null;
  const send = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = undefined;
    const held = knownOf(layer);
    const newer = Object.values(store.getState().projects)
      .flatMap((p) => {
        const seq = seenOf(me, hubKey(hub, projectId(p)));
        return seq === undefined || seq <= (held.get(projectId(p)) ?? -1) ? [] : [{ projectRef: { machineId: p.machineId, projectId: p.projectId }, seq }];
      })
      .slice(0, READS_MAX);
    if (newer.length === 0) return;
    sentAt.current = Date.now();
    void layer.call("chat_reads_set", { reads: newer }).then((out) => {
      if (!out.ok) return;
      // The hub names what it keeps; one it doesn't have, or that isn't yours to read, isn't sent again as it is.
      for (const r of [...newer, ...out.output.reads]) held.set(projectId(r.projectRef), Math.max(held.get(projectId(r.projectRef)) ?? -1, r.seq));
    });
  }, [layer, store, hub, me]);
  useEffect(() => {
    if (!syncs || timer.current !== undefined) return;
    const wait = sentAt.current + SEND_AFTER_MS - Date.now();
    if (wait <= 0) send();
    else timer.current = setTimeout(send, wait);
  }, [syncs, seen, send]);
  useEffect(() => {
    const flush = () => {
      if (timer.current !== undefined) send();
    };
    const hidden = () => {
      if (document.visibilityState === "hidden") flush();
    };
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", hidden);
    return () => {
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", hidden);
      flush();
    };
  }, [send]);

  const onEvent = useCallback(
    (event: HubEvent) => {
      if (event.type !== "chat.message" || me === undefined) return;
      const data = eventData(event as HubEventOf<"chat.message">);
      const mine = data?.message !== undefined && wroteHere(data.message, me);
      if (mine) markSeen({ [seenKey(me, hubKey(hub, projectId(data.projectRef)))]: data.seq });
      // Too big for the event to say who wrote it: the hub's own mark does, as it does that one marked unread is read by it.
      if (mine ? marked.has(projectId(data.projectRef)) : data?.author === "human" && data.message === undefined) void layer.queryClient.invalidateQueries({ queryKey: ["call", "chat_reads_get"] });
    },
    [hub, layer, me, marked],
  );
  useHubEvents(onEvent);
  return seen;
};

/** This hub's part of the icon's number, with `open` the chat on screen; undefined while it isn't known. */
export const useIconCount = (open: ProjectKey | null): number | undefined => {
  const rows = useData(selectProjectList);
  const today = useData(selectNeedsYouTotal);
  const chats = useData((s) => s.chatStates);
  const me = useData((s) => s.me);
  const reads = useHubReads();
  const marked = useMarkedUnread();
  const { hub } = useDataLayer();
  const all = useSeen();
  const sections = useSections();
  const atWindow = useHere();
  const reading = open !== null && atWindow ? projectId(open) : undefined;
  return useMemo(() => {
    if (reads === null) return today;
    if (reads === undefined || rows === undefined) return undefined;
    const hidden = new Set(sections?.find((s) => s.id === HIDDEN_SECTION)?.chats.map(projectId));
    // The hub's marks and the open chat's newest message are seen before useChatReads has noted them, so the number
    // never blinks up on the way.
    const theirs = new Map(reads.map((r) => [projectId(r.projectRef), r.seq]));
    const seenOn = (r: ProjectRow): number | undefined => {
      const marks = [seenIn(all, me, hubKey(hub, r.key)), theirs.get(r.key), r.key === reading ? r.lastSeq : undefined].filter((n) => n !== undefined);
      return marks.length === 0 ? undefined : Math.max(...marks);
    };
    return rows.filter((r) => countsOnIcon(chats[r.key], { me, seen: seenOn(r), quiet: isArchived(r.project) || hidden.has(r.key), markedUnread: marked.has(r.key) })).length;
  }, [reads, today, rows, chats, me, all, sections, reading, hub, marked]);
};
