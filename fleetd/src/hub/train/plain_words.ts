// What a change makes different for the person, as its writer says it in the description's `In plain words:` line: the
// chat opens with it when the change is theirs to merge (ready_text.ts), and its lead reads it when the change lands.
import { redact } from "../../shared/redact.ts";
import { oneLine } from "../../shared/text.ts";

/** One or two sentences, with room for what wasn't tested. */
const MAX = 600;
const LABEL = /^[\s>*_#-]*in plain words[*_]*\s*:[*_]*\s*(.*)$/i;
/** Where its paragraph ends: a blank line, a heading, a list, a table, a fence, or a line with a label of its own ("Tests:"). */
const ENDS = /^\s*(?:$|#{1,6}\s|[-*+]\s|\d+[.)]\s|\||```|~~~|<!--|[\s>*_-]*(?:unsure|fixes a bug from|co-authored-by)[*_]*\s*:)/i;
const PROOF = /^[\s*_]*(?:tests?|tested|checks?|screenshots?|proof|evidence|verification|verified|how)\b[^:.]{0,40}:/i;
const LABELLED = /^[\s*_]*[A-Z][\w-]*(?: [\w-]+){0,3}[*_]*:(?:[\s*_]|$)/;
/** A line saying what wasn't tested: the one kind that still belongs to the words below their complete line. */
const UNTESTED = /^[\s*_]*(?:not (?:yet )?tested|untested|what (?:i didn['’]t|wasn['’]t|isn['’]t) test(?:ed)?|(?:i|we) (?:did not|didn['’]t|have not|haven['’]t) (?:yet )?test(?:ed)?|(?:it|this) (?:was not|wasn['’]t|is not|isn['’]t|has not been|hasn['’]t been) (?:yet )?tested)\b/i;
const ends = (line: string) => ENDS.test(line) || (!UNTESTED.test(line) && (PROOF.test(line) || LABELLED.test(line)));
/** Whether `next` is a new sentence below `line`, not the rest of a wrapped one: a full stop ended it, or a short line did and a capital follows. */
const starts = (line: string, next: string) => /[.!?…]["'”’)*_`]*\s*$/.test(line) || (line.trim().length < 60 && !/^\s*\p{Ll}/u.test(next));

/** Without its Markdown. A sign that means something stays: -$5, < $50, ~3 s, 2 * 4. */
const unstyled = (text: string) =>
  text
    .replace(/<!--.*?-->/g, "")
    // A button's name that asks ("Forgot your password?") is no question to the person.
    .replace(/("|`|\*\*|\*)([^"`*]*\?)\1/g, "“$2”")
    .replace(/^\s*<(.*)>\s*$/, "$1")
    .replace(/<\/?(?:a|b|br|code|em|i|kbd|p|span|strong|sub|sup|u)(?:\s[^<>]*)?\/?>/gi, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/`/g, "")
    .replace(/(\*\*|__|~~)(?=\S)(.+?)(?<=\S)\1/g, "$2")
    .replace(/(?<![\w*\\])\*(?=[^\s*])([^*]+)(?<=[^\s*])\*(?![\w*])/g, "$1")
    .replace(/^\s*(?:#{1,6}|[-+*])\s+(?=\p{L})/u, "")
    .replace(/\*\*\s*$/, "");

/** Those words on one line with no Markdown to style the message; undefined when the description has none. */
export function plainWords(body: string | null | undefined): string | undefined {
  const lines = (body ?? "").split(/\r?\n/);
  const at = lines.findIndex((line) => LABEL.test(line));
  if (at < 0) return undefined;
  const quoted = /^\s*>/.test(lines[at]!);
  const said = [LABEL.exec(lines[at]!)![1]!];
  let above = lines[at]!;
  for (const next of lines.slice(at + 1)) {
    const line = quoted ? next.replace(/^\s*>\s?/, "") : next;
    if (ends(line) || (starts(above, line) && !UNTESTED.test(line))) break;
    said.push(line);
    above = line;
  }
  const plain = oneLine(redact(unstyled(said.join(" "))), MAX);
  return /[\p{L}\p{N}]/u.test(plain) ? plain : undefined;
}
