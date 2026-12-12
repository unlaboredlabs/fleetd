// What a lead is asking the person, shared by the hub, push and the desktop's “Show” button.
import type { ChatPart } from "./contracts/contracts";

type Question = { part: number; count: number };

const endsInQuestion = (line: string) => line.replace(/[\s*_`)"]+$/u, "").endsWith("?");
const questionMark = /\?[*_`)"]*(?:\s|$)/;
const example = /^(?:```|~~~|>|\|)/;
const explains = /\banswers (?:this|these|the) questions?:$/i;
const addressed = /\b(?:you|your)\b/i;

/** An explicit ask identifies the questions, not the prose or list of options beside it. For plain text,
 * keep standalone questions even before context, but not a heading over a list or an introduced group
 * of examples. Numbered decisions can include a recommendation after each question. */
export function questionParts(text: string, parts?: readonly ChatPart[]): Question[] {
  const bubbles = parts?.length ? parts : [{ start: 0, end: text.length }];
  const asks = bubbles.flatMap((p, part) => p.block?.kind === "ask" ? [{ part, count: 1 }] : []);
  if (asks.length) return asks;

  if (!text.includes("?")) return [];
  const paragraphs = parts?.length
    ? parts.map((bubble, part) => ({ part, words: bubble.block ? "" : text.slice(bubble.start, bubble.end).trim() }))
    : text.split(/\r?\n[ \t]*\r?\n/).map((words) => ({ part: 0, words: words.trim() }));
  return paragraphs.flatMap(({ part, words }, index) => {
    if (!words.includes("?") || example.test(words)) return [];
    const lines = words.split("\n");
    const numbered = lines.filter((line) => /^\s*\d{1,2}[.)]/.test(line) && questionMark.test(line));
    if (numbered.length) {
      const intro = paragraphs[index - 1]?.words ?? "";
      if (explains.test(intro) && !addressed.test(intro) && !addressed.test(words) && numbered.every(endsInQuestion)) return [];
      return [{ part, count: numbered.length }];
    }
    const end = lines.at(-1)?.trim() ?? "";
    if (!endsInQuestion(end) || end.startsWith(">")) return [];
    if (!addressed.test(end)) {
      const next = paragraphs[index + 1]?.words ?? "";
      if (/^(?:yes|no)[.!](?:\s|$)/i.test(next)) return [];
      if (/^what changed\?$/i.test(end) && /^(?:\d{1,2}[.)]|[-*+])\s/.test(next)) return [];
      const intro = end.slice(0, end.indexOf(":") + 1);
      const subject = end.slice(intro.length).trim();
      const emphasized = subject.startsWith("**") && subject.indexOf("**", 2) === subject.length - 2;
      if (explains.test(intro) && (emphasized || subject.indexOf("?") === subject.length - 1)) return [];
      if (emphasized && /\baround \w+ questions:$/i.test(intro)) return [];
    }
    return [{ part, count: 1 }];
  });
}
