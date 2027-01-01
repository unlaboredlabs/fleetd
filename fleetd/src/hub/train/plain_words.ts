// What a change makes different for the person, as its writer says it in the description's `In plain words:` line: the
// chat opens with it when the change is theirs to merge (ready_text.ts), and its lead reads it when the change lands.
import { redact } from "../../shared/redact.ts";
import { oneLine } from "../../shared/text.ts";

/** One or two sentences, with room for what wasn't tested. */
const MAX = 600;
const LABEL = /^[\s>*_#-]*in plain words[*_]*\s*:[*_]*\s*(.*)$/i;
/** Where its paragraph ends: a blank line, a heading, a list, a table, a fence, or a line the description labels for others. */
const ENDS = /^\s*(?:$|#|[-*+]\s|\d+[.)]\s|\||```|~~~|<!--|[*_]*(?:unsure|fixes a bug from|co-authored-by)[*_]*\s*:)/i;

/** Those words on one line with no Markdown to style the message; undefined when the description has none. */
export function plainWords(body: string | null | undefined): string | undefined {
  const lines = (body ?? "").split(/\r?\n/);
  const at = lines.findIndex((line) => LABEL.test(line));
  if (at < 0) return undefined;
  const said = [LABEL.exec(lines[at]!)![1]!];
  for (const line of lines.slice(at + 1)) {
    if (ENDS.test(line)) break;
    said.push(line);
  }
  const plain = said.join(" ")
    .replace(/<!--.*?-->/g, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[`*<>[\]\\~]/g, "")
    .replace(/^[\s#+-]+/, "");
  return oneLine(redact(plain), MAX) || undefined;
}
