// What a lead is asking the person, shared by the hub, push and the desktop's “Show” button.
import type { ChatPart } from "./contracts/contracts";

type Question = { part: number; count: number };

const endsInQuestion = (line: string) => line.replace(/[\s*_`)"]+$/u, "").endsWith("?");
const questionMark = /\?[*_`)"]*(?:\s|$)/;
const example = /^(?:```|~~~|>|\|)/;
const addressed = /\b(?:you|your|please)\b/i;
const personal = /\b(?:I|me|my)\b/i;
const listItem = /^\s*(?:\d{1,2}[.)]|[-*+])\s+/;

function introducedTopics(intro: string, body: string, next: string): boolean {
  if (!intro.endsWith(":") || addressed.test(intro) || addressed.test(body) || personal.test(body)) return false;
  const labeled = /\bquestions?:$/i.test(intro);
  const collective = /\b(?:we|us|our)\b/i.test(body);
  const elaborated = /[.!]$/.test(next) && !example.test(next) && !addressed.test(next) && !personal.test(next);
  return (labeled && collective) || (elaborated && (labeled || collective));
}

function statementList(words: string): boolean {
  return listItem.test(words) && words.split("\n").every((line) => !line.trim() || (listItem.test(line) && /[.!][*_`)"]*\s*$/.test(line)));
}

/** An explicit ask identifies the questions, not the prose or list of options beside it. For plain text,
 * keep standalone questions even before context, but not a heading over a list or an introduced group
 * of examples. Numbered decisions can include a recommendation after each question. */
export function questionParts(text: string, parts?: readonly ChatPart[]): Question[] {
  const bubbles = parts?.length ? parts : [{ start: 0, end: text.length }];
  const asks = bubbles.flatMap((p, part) => p.block?.kind === "ask" ? [{ part, count: 1 }] : []);
  if (asks.length) return asks;

  if (!text.includes("?")) return [];
  const plain = (words: string) => words.replaceAll("**", "").replaceAll("__", "").trim();
  const paragraphs = parts?.length
    ? parts.map((bubble, part) => ({ part, words: bubble.block ? "" : plain(text.slice(bubble.start, bubble.end)) }))
    : text.split(/\r?\n[ \t]*\r?\n/).map((words) => ({ part: 0, words: plain(words) }));
  return paragraphs.flatMap(({ part, words }, index) => {
    if (!words.includes("?") || example.test(words)) return [];
    const lines = words.split("\n").map((line) => line.trim());
    const previous = paragraphs[index - 1]?.words ?? "";
    const next = paragraphs[index + 1]?.words ?? "";
    const numbered = lines.filter((line) => /^\s*\d{1,2}[.)]/.test(line) && questionMark.test(line));
    if (numbered.length) {
      const intro = lines[0]?.endsWith(":") ? lines[0] : previous;
      if (introducedTopics(intro, numbered.join("\n"), next) && numbered.every(endsInQuestion)) return [];
      return [{ part, count: numbered.length }];
    }
    const last = lines.findLastIndex((line) => !listItem.test(line));
    const end = lines.at(last) ?? "";
    if (!endsInQuestion(end) || end.startsWith(">")) return [];
    const following = last >= 0 && last < lines.length - 1 ? lines.slice(last + 1).join("\n") : next;
    const split = end.indexOf(":") + 1;
    const intro = split ? end.slice(0, split) : lines[last - 1] ?? previous;
    const body = end.slice(split);
    if (introducedTopics(intro, body, following)) return [];
    if (!addressed.test(end) && !personal.test(end) && (statementList(following) || /^(?:yes|no)[.!](?:\s|$)/i.test(following))) return [];
    return [{ part, count: 1 }];
  });
}
