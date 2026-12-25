import type { ChatMessage, ChatPart } from "./contracts/contracts";

type Question = { part: number; count: number };

const isCard = (part: ChatPart) => part.block?.kind === "ask";

/**
 * The bot's hello, which waits for nobody however it ends ("What should this bot do?"): its first words in a chat where
 * nobody had written, or the ones that crossed the first request on their way. A card it asked with still waits,
 * and so does what it asked one person by name. `messages` are oldest first.
 */
export function greeting(messages: readonly ChatMessage[]): string | undefined {
  const first = messages[0];
  if (first?.seq === 1 && first.author === "lead" && !first.for && !first.item && !first.parts?.some(isCard)) return first.messageId;
  return overtakenIntro(messages);
}

function overtakenIntro(messages: readonly ChatMessage[]): string | undefined {
  const [request, hello] = messages;
  if (request?.seq !== 1 || request.author !== "human" || request.replyTo || hello?.seq !== 2 || hello.author !== "lead") return undefined;
  if (hello.addressed?.length !== 0 || hello.parts?.some(isCard)) return undefined;
  const person = request.person?.personId;
  if (hello.for && hello.for.personId !== person) return undefined;
  for (const reply of messages.slice(2)) {
    if (reply.author === "human") break;
    if (reply.author !== "lead" || reply.state !== "final" || reply.item || reply.history || (reply.for && reply.for.personId !== person)) continue;
    if (reply.closed || reply.addressed === undefined || reply.addressed.includes(request.messageId)) return hello.messageId;
  }
  return undefined;
}

const endsInQuestion = (line: string) => line.replace(/[\s*_`)"]+$/u, "").endsWith("?");
const listItem = /^(?:\d{1,2}[.)]|[-*+]\s+)/;
const questionMark = /\?[*_`)"]*(?:\s|$)/;

function countQuestions(words: string, explicit: boolean): number {
  const lines = words.split(/\r?\n/).map((line) => line.trim());
  const items = lines.filter((line) => listItem.test(line) && questionMark.test(line));
  if (explicit) return items.length || Number(words.trim() !== "");
  if (/^(?:```|~~~)/.test(words.trimStart())) return 0;
  return items.length || Number(lines.some((line) => !/^(?:>|\|)/.test(line) && endsInQuestion(line)));
}

export function questionParts(text: string, parts?: readonly ChatPart[]): Question[] {
  const bubbles: readonly ChatPart[] = parts?.length ? parts : [{ start: 0, end: text.length }];
  const cards = bubbles.flatMap((bubble, part) => bubble.block?.kind === "ask" ? [{ part, count: 1 }] : []);
  if (cards.length) return cards.filter(({ part }) => !bubbles[part]?.dismissed);
  if (!text.includes("?") && !bubbles.some((bubble) => bubble.reply === "ask")) return [];
  return bubbles.flatMap((bubble, part) => {
    if (bubble.block || bubble.reply === "info") return [];
    const count = countQuestions(text.slice(bubble.start, bubble.end), bubble.reply === "ask");
    return count ? [{ part, count }] : [];
  });
}
