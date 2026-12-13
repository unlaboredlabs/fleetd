// What a lead is asking the person, shared by the hub, push and the desktop's “Show” button.
import type { ChatPart } from "./contracts/contracts";

type Question = { part: number; count: number };

const endsInQuestion = (line: string) => line.replace(/[\s*_`)"]+$/u, "").endsWith("?");
const questionMark = /\?[*_`)"]*(?:\s|$)/;
const example = /^(?:```|~~~|>|\|)/;
const listItem = /^\s*(?:\d{1,2}[.)]|[-*+])\s+/;
const directAsk = /\b(?:please\s+\w+|(?:can|would|could) you|should (?:I|we|you))\b/i;
const instruction = (words: string) => directAsk.test(words) || /\b(?:you to answer|need (?:answers?|your?))\b/i.test(words);

function statementList(words: string): string[] {
  if (questionMark.test(words)) return [];
  const lines = words.split("\n").filter((line) => line.trim());
  return lines.every((line) => listItem.test(line)) ? lines : [];
}

function introducedTopics(intro: string, body: string, next: string, attached: string): boolean {
  if (!intro.endsWith(":") || instruction(intro)) return false;
  const context = [attached, next].filter((words) => words && !questionMark.test(words));
  if (directAsk.test(body) || context.some((words) => instruction(words) || /^(?:pick|choose)\s+one\b/im.test(words))) return false;
  const clauses = body.split(questionMark);
  if (clauses.some((clause) => /^(?:I|we) need (?:answers?|your?)\b/i.test(clause.replace(listItem, "").trimStart()))) return false;
  const framing = intro.replace(/ for you:$/i, ":");
  if (/\s(?:answers|will answer):$/i.test(framing) || /\b(?:around|answers|(?:to|will) answer)\s+(?:\S+\s+)?questions?:$/i.test(framing)) return true;
  const topics = clauses.length - 1;
  if (topics < 2 || /\b(?:for|from) you:$/i.test(intro)) return false;
  if (context.some((words) => /^each\s+/i.test(words))) return true;
  return /\s(?:\S+\s+questions|will show):$/i.test(intro) && context.some((words) => statementList(words).length === topics);
}

function answeredByList(heading: string, words: string, after: string): boolean {
  if (after || instruction(heading) || instruction(words) || !statementList(words).length) return false;
  return /^(?:which|what)\b.+\bdoes\b.+\bshow\?$/i.test(heading)
    || /^what (?:(?:has )?changed|did we change)\?$/i.test(heading)
    || /^(?:why does .+|what slowed .+ down)\?$/i.test(heading);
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
    const lastQuestion = questions.at(-1);
    if (lastQuestion !== undefined) {
      const intro = lines[0]?.endsWith(":") ? lines[0] : previous;
      const attached = lines.slice(lines.lastIndexOf(lastQuestion) + 1).join("\n").trim();
      if (introducedTopics(intro, questions.join("\n"), next, attached)) return [];
      return [{ part, count: questions.length }];
    }
    const last = lines.findLastIndex((line) => !listItem.test(line) && endsInQuestion(line));
    if (last < 0) return [];
    const end = lines[last] ?? "";
    if (end.startsWith(">")) return [];
    const attached = last < lines.length - 1;
    const following = attached ? lines.slice(last + 1).join("\n") : next;
    const after = attached ? next : paragraphs[index + 2]?.words ?? "";
    const split = end.indexOf(":") + 1;
    const intro = split ? end.slice(0, split) : lines[last - 1] ?? previous;
    const body = end.slice(split);
    if (introducedTopics(intro, body, next, attached ? following : "")) return [];
    if (answeredByList(end, following, after) || /^(?:yes|no)[.!](?:\s|$)/i.test(following)) return [];
    return [{ part, count: 1 }];
  });
}
