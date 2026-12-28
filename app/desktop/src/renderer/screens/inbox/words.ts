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

/** A question as the list says it: its words, on one run. */
export const lineOf = (text: string): string => plainText(text).replace(/\s+/g, " ").trim();
