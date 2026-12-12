// What a lead is asking the person, shared by the hub, push and the desktop's “Show” button.
import type { ChatPart } from "./contracts/contracts";

type Question = { part: number; count: number };

const endsInQuestion = (line: string) => line.replace(/[\s*_`)"]+$/u, "").endsWith("?");
const questionMark = /\?[*_`)"]*(?:\s|$)/;
const example = /^(?:```|~~~|>|\|)/;
const addressed = /\b(?:you|your|please)\b/i;
const personal = /\b(?:I|me|my)\b/i;
const listItem = /^\s*(?:\d{1,2}[.)]|[-*+])\s+/;

function introducedTopics(intro: string, body: string): boolean {
  if (!intro.endsWith(":") || addressed.test(intro) || addressed.test(body) || personal.test(body)) return false;
  if (/\baround\b/i.test(intro) && /\bquestions?:$/i.test(intro)) return true;
  return !personal.test(intro) && /\s(?:answers?|shows?)\b/i.test(intro);
}

function answeredByList(heading: string, words: string, after: string): boolean {
  if (!listItem.test(words) || questionMark.test(words) || addressed.test(words) || addressed.test(after)) return false;
  return /^(?:what|why|how)\b/i.test(heading) && !/\bshould\b/i.test(heading);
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
    const questions = lines.filter((line) => listItem.test(line) && questionMark.test(line));
    if (questions.length) {
      const intro = lines[0]?.endsWith(":") ? lines[0] : previous;
      if (introducedTopics(intro, questions.join("\n")) && questions.every(endsInQuestion)) return [];
      return [{ part, count: questions.length }];
    }
    const last = lines.findLastIndex((line) => !listItem.test(line));
    const end = lines.at(last) ?? "";
    if (!endsInQuestion(end) || end.startsWith(">")) return [];
    const attached = last >= 0 && last < lines.length - 1;
    const following = attached ? lines.slice(last + 1).join("\n") : next;
    const after = attached ? next : paragraphs[index + 2]?.words ?? "";
    const split = end.indexOf(":") + 1;
    const intro = split ? end.slice(0, split) : lines[last - 1] ?? previous;
    const body = end.slice(split);
    if (introducedTopics(intro, body)) return [];
    if (!addressed.test(end) && !personal.test(end) && (answeredByList(end, following, after) || /^(?:yes|no)[.!](?:\s|$)/i.test(following))) return [];
    return [{ part, count: 1 }];
  });
}
