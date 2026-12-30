import type { InboxItem } from "../../../shared/contracts";
import { inboxDated } from "../../../shared/inbox";
import { plainText } from "../../../shared/plain";
import { whenShort } from "../shell/Sidebar";
import type { Said } from "./inbox";

/** What was said to an item, in one line. */
export const saidWords = (said: Said | undefined): string => {
  if (said?.dismiss === true) return "Dismissed";
  const text = said?.text?.trim() ?? "";
  const files = Array.isArray(said?.files) ? said.files.length : 0;
  const words = text !== "" ? text : files > 0 ? `${String(files)} ${files === 1 ? "file" : "files"}` : "Answered";
  return said?.by === undefined ? words : `${said.by.name}: ${words}`;
};

/** When it was asked, only once that is no longer today. */
export const dateOf = (iso: string): string | undefined => (inboxDated(iso, new Date()) ? whenShort(iso) : undefined);

const flat = (text: string): string => plainText(text).replace(/\s+/g, " ").trim();
/** What was said before a question is shown with it only where both fit its three lines. */
const ROOM = 80;

/**
 * A question as the list says it: its words on one run. Without an order's name to say what it is about, and after a
 * failure, what was said before it comes first.
 */
export const lineOf = ({ text, line, job, failed }: Pick<InboxItem, "text" | "line" | "job" | "failed">): string => {
  const words = flat(text);
  const before = job === undefined || failed === true ? flat(line ?? "") : "";
  return before !== "" && before.length + words.length < ROOM ? `${before} ${words}` : words;
};
