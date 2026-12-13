import type { ChatPart } from "./contracts/contracts";

type Question = { part: number; count: number };

const endsInQuestion = (line: string) => line.replace(/[\s*_`)"]+$/u, "").endsWith("?");
const numbered = /^\d{1,2}[.)]/;
const bullet = /^[-*+]\s+/;
const questionMark = /\?[*_`)"]*(?:\s|$)/;

function countQuestions(words: string, explicit: boolean): number {
  const lines = words.split(/\r?\n/).map((line) => line.trim());
  const items = lines.filter((line) => (numbered.test(line) && questionMark.test(line)) || (bullet.test(line) && endsInQuestion(line)));
  if (explicit) return items.length || Number(words.trim() !== "");
  if (/^(?:```|~~~)/.test(words.trimStart())) return 0;
  return items.length || Number(lines.some((line) => !/^(?:>|\|)/.test(line) && endsInQuestion(line)));
}

export function questionParts(text: string, parts?: readonly ChatPart[]): Question[] {
  const bubbles: readonly ChatPart[] = parts?.length ? parts : [{ start: 0, end: text.length }];
  const cards = bubbles.flatMap((bubble, part) => bubble.block?.kind === "ask" ? [{ part, count: 1 }] : []);
  if (cards.length) return cards;
  if (!text.includes("?") && !bubbles.some((bubble) => bubble.reply === "ask")) return [];
  return bubbles.flatMap((bubble, part) => {
    if (bubble.block || bubble.reply === "info") return [];
    const count = countQuestions(text.slice(bubble.start, bubble.end), bubble.reply === "ask");
    return count ? [{ part, count }] : [];
  });
}
