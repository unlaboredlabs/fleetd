// What you put on a chat by hand, carried to the hub for each of your devices: marked unread, and read again as you open
// it, and the questions you dismissed (chat/hiddenWait.ts). It draws nothing, and nothing the first chat shows waits on
// it, so it loads once that has shown.
import { useEffect, useRef } from "react";
import { QUESTIONS_DISMISS } from "../../../shared/chatUnseen";
import type { ProjectRef, ToolOutput } from "../../../shared/contracts";
import { callKey, type DataLayer } from "../../src/data/queries";
import { hubKey, useData, useDataLayer } from "../../src/data/react";
import { forgetWait, useHiddenWaits } from "../chat/hiddenWait";
import { projectId } from "./model";
import { useHere, useHubReads } from "./reads";
import type { ProjectKey } from "./routes";

/** Marks a chat unread by hand, or read again, on each of your devices; its row takes it at once. */
export const markUnread = async (layer: DataLayer, chat: ProjectRef, seq: number, unread: boolean): Promise<string | undefined> => {
  const { queryClient } = layer;
  const queryKey = callKey("chat_reads_get", {});
  const id = projectId(chat);
  // A read on its way is from before this.
  await queryClient.cancelQueries({ queryKey });
  queryClient.setQueryData<ToolOutput<"chat_reads_get">>(queryKey, (was) => {
    if (was === undefined) return was;
    const mark = was.reads.find((r) => projectId(r.projectRef) === id);
    return { ...was, reads: [...was.reads.filter((r) => r !== mark), { projectRef: chat, seq: Math.max(mark?.seq ?? 0, seq), ...(unread ? { unread } : {}) }] };
  });
  const out = await layer.call("chat_reads_set", { reads: [{ projectRef: chat, seq, unread }] });
  void queryClient.invalidateQueries({ queryKey });
  return out.ok ? undefined : out.error.message;
};

/** This hub's, with `open` its chat on screen. */
export function HandMarks({ open }: { open: ProjectKey | null }) {
  const layer = useDataLayer();
  const { hub } = layer;
  const live = useData((s) => s.fresh && s.hub.phase === "live");
  const reads = useHubReads();

  // Opening a chat, or coming back to the window with it open, reads one marked unread by hand; a mark that comes while
  // you are in it stays, as you or another device made it just now.
  const visit = useHere() && open !== null ? projectId(open) : null;
  const visited = useRef<string | null>(null);
  useEffect(() => {
    if (visit === null) visited.current = null;
    if (visit === null || !live || !reads || visited.current === visit) return;
    visited.current = visit;
    const mark = reads.find((r) => projectId(r.projectRef) === visit);
    if (mark?.unread === true) void markUnread(layer, mark.projectRef, mark.seq, false);
  }, [visit, live, reads, layer]);

  // What was hidden here is dismissed on the hub, once per connection, what was hidden before it could be too; a mark
  // whose chat waits on nothing any more is forgotten.
  const hidden = useHiddenWaits();
  const chats = useData((s) => s.chatStates);
  const serves = useData((s) => s.features.includes(QUESTIONS_DISMISS));
  const sent = useRef(new Map<string, number>());
  useEffect(() => {
    if (!live) return sent.current.clear();
    for (const [key, state] of Object.entries(chats)) {
      const chat = hubKey(hub, key);
      const mark = hidden[chat];
      if (mark === undefined) continue;
      if (!state.needsYou) forgetWait(chat);
      else if (serves && mark.through > 0 && sent.current.get(chat) !== mark.through) {
        sent.current.set(chat, mark.through);
        void layer.call("chat_ask_dismiss", { projectRef: state.projectRef, through: mark.through });
      }
    }
  }, [live, serves, hidden, chats, hub, layer]);
  return null;
}
