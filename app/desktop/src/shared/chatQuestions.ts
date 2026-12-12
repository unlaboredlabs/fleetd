// What a lead is asking the person, shared by the hub, push and the desktop's “Show” button.
import type { ChatPart } from "./contracts/contracts";

type Question = { part: number; count: number };

const endsInQuestion = (line: string) => line.replace(/[\s*_`)"]+$/u, "").endsWith("?");
const questionMark = /\?[*_`)"]*(?:\s|$)/;
const example = /^(?:```|~~~|>|\|)/;
const addressed = /\b(?:you|your|please)\b/i;
const personal = /\b(?:I|me|my)\b/i;
const listItem = /^\s*(?:\d{1,2}[.)]|[-*+])\s+/;
const report = /\b(?:dashboard|charts?)\b/i;
const decision = /\b(?:should|would|could|need|needed|open)\b/i;

function introducedTopics(intro: string, body: string, next: string): boolean {
  if (!intro.endsWith(":") || addressed.test(intro + body) || personal.test(body) || decision.test(intro + body)) return false;
  if (!listItem.test(next) && !questionMark.test(next) && (addressed.test(next) || personal.test(next))) return false;
  const subject = intro.replace(/(?:^|\s+)\S+\s+questions?:$/i, "");
  const ongoing = /\b(?:are|is|['’]s)\s+(?:\w+\s+)?\w+ing\b/i.test(body);
  if (subject === intro) return report.test(intro) && (ongoing || report.test(next));
  if (!subject.includes(" ")) return false;
  if (report.test(subject.substring(0, subject.lastIndexOf(" ")))) return true;
  if (report.test(next)) return true;
  return /(?:['’](?:ll|ve)|\bwill)\s+/i.test(subject) && (ongoing || listItem.test(next));
}

function answeredByList(heading: string, words: string, after: string): boolean {
  if (after || questionMark.test(words) || addressed.test(words) || decision.test(heading)) return false;
  const lines = words.split("\n").filter((line) => line.trim());
  if (!lines.length || !lines.every((line) => listItem.test(line))) return false;
  if (report.test(heading) && /\bdoes\b/i.test(heading)) return true;
  const statements = lines.map((line) => line.replace(listItem, ""));
  if (/^\S+\s+\w{3,}ed\b/i.test(heading) && statements.some((line) => /\b\w{3,}ed\b/i.test(line) && line.includes(" "))) return true;
  return /^why\s+does\b/i.test(heading) && statements.every((line) => /^\S+\s+\S+\s+\S+/.test(line));
}

/** An ask block identifies the decision, not its surrounding prose. Otherwise each bubble's own reply
 * intent wins. Only unmarked prose needs the legacy fallback, including numbered decisions with recommendations. */
export function questionParts(text: string, parts?: readonly ChatPart[]): Question[] {
  const bubbles = parts?.length ? parts : [{ start: 0, end: text.length }];
  const asks = bubbles.flatMap((p, part) => p.block?.kind === "ask" ? [{ part, count: 1 }] : []);
  if (asks.length) return asks;

  if (!text.includes("?") && !bubbles.some((bubble) => bubble.reply === "ask")) return [];
  const plain = (words: string) => words.replaceAll("**", "").replaceAll("__", "").trim();
  const paragraphs = parts?.length
    ? parts.map((bubble, part) => ({ part, words: bubble.block ? "" : plain(text.slice(bubble.start, bubble.end)) }))
    : text.split(/\r?\n[ \t]*\r?\n/).map((words) => ({ part: 0, words: plain(words) }));
  return paragraphs.flatMap(({ part, words }, index) => {
    if (bubbles[part]?.reply === "info") return [];
    const lines = words.split("\n").map((line) => line.trim());
    const questions = lines.filter((line) => listItem.test(line) && questionMark.test(line));
    if (bubbles[part]?.reply === "ask") return [{ part, count: questions.length || 1 }];
    if (!words.includes("?") || example.test(words)) return [];
    const previous = paragraphs[index - 1]?.words ?? "";
    const next = paragraphs[index + 1]?.words ?? "";
    if (questions.length) {
      const intro = lines[0]?.endsWith(":") ? lines[0] : previous;
      if (introducedTopics(intro, questions.join("\n"), next)) return [];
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
    if (introducedTopics(intro, body, next)) return [];
    if (!addressed.test(end) && !personal.test(end) && (answeredByList(end, following, after) || /^(?:yes|no)[.!](?:\s|$)/i.test(following))) return [];
    return [{ part, count: 1 }];
  });
}
