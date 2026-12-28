import { changeDraft } from "../../draftsStore";
import type { InboxEntry, InboxRefusal } from "../../inbox";
import type { Session } from "../../session";
import type { Key } from "../../store";
import { haptics } from "../../ui/haptics";
import { askDraft } from "./chat";

/** Words in a question's field again, before anything written there since. */
export const intoField = (key: Key, id: string, words: string): void =>
  changeDraft(askDraft(key, id), (d) => ({ ...d, text: d.text.trim() === "" ? words : `${words}\n${d.text}` }));

/** Undo: the question waits again, and words of your own are back in its field; an answer of the bot's is a tap away. */
export const takeBack = (session: Session, key: Key, entry: InboxEntry): void => {
  haptics.tap();
  const words = session.inbox.undo(key, entry.id);
  if (words !== undefined && words !== "" && entry.item.options?.includes(words) !== true) intoField(key, entry.id, words);
};

/** What the person is told when the hub didn't take an answer or an Undo, and the words that are theirs again. */
export const refusalWords = (what: InboxRefusal): { readonly title: string; readonly message: string; readonly back?: { readonly id: string; readonly text: string } } => {
  if (what.t === "sent") return { title: "Already sent", message: "The bot has your answer. Write to it in the chat to change it." };
  if (what.t === "undo") return { title: "Couldn't undo", message: what.message };
  const own = what.op.dismiss !== true && what.op.text !== undefined && what.op.text !== "" && what.op.item.options?.includes(what.op.text) !== true;
  const back = own ? { back: { id: what.op.id, text: what.op.text! } } : {};
  if (what.t === "answered") return { title: "Already answered", message: "It was answered on another device.", ...back };
  return { title: what.op.dismiss === true ? "Couldn't dismiss it" : "Couldn't send your answer", message: what.message, ...back };
};
