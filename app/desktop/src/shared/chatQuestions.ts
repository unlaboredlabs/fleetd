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
  const hasCard = bubbles.some(isCard);
  if (!hasCard && !text.includes("?") && !bubbles.some((bubble) => bubble.reply === "ask")) return [];
  return bubbles.flatMap((bubble, part) => {
    if (isCard(bubble)) return bubble.dismissed ? [] : [{ part, count: 1 }];
    if (bubble.block || bubble.reply === "info" || (hasCard && bubble.reply !== "ask")) return [];
    const count = countQuestions(text.slice(bubble.start, bubble.end), bubble.reply === "ask");
    return count ? [{ part, count }] : [];
  });
}

/** Where a new sentence starts within a line: past an end mark, before a capital, a number or an opening quote or mark. */
const sentenceStart = /(?<!\b(?:e\.g|i\.e|vs|etc))[.!?][*_`)"]*\s+(?=[*_`("'[]*[A-Z0-9\u00c0-\uffff])/g;

/**
 * The end of a bubble of words that is its question, for the inbox and the card that stands for it: from the first list
 * item that asks, else from the question its last asking line ends with (several in a row stay together). Always the
 * exact end of `text`, trailing space aside. Undefined when nothing there reads as a question.
 */
export function questionTail(text: string): string | undefined {
  const words = text.trimEnd();
  let at = 0;
  const lines = words.split("\n").map((line) => {
    const start = at;
    at += line.length + 1;
    return { start, line };
  });
  const item = lines.find(({ line }) => listItem.test(line.trim()) && questionMark.test(line));
  if (item) return words.slice(item.start).trimStart();
  const asks = lines.findLast(({ line }) => !/^\s*(?:>|\|)/.test(line) && endsInQuestion(line));
  if (!asks) return undefined;
  const starts = [0, ...[...asks.line.matchAll(sentenceStart)].map((hit) => hit.index + hit[0].length)];
  let first = starts.length - 1;
  while (first > 0 && endsInQuestion(asks.line.slice(starts[first - 1], starts[first]))) first--;
  const tail = words.slice(asks.start + (starts[first] ?? 0)).trimStart();
  // Bold that opened earlier in the line would be cut in two.
  return tail.split("**").length % 2 === 1 ? tail : words.slice(asks.start).trimStart();
}

/** Opening marks the hub reads when it gets the whole reply. `[reply:ask W12 failed]`: which order asks, and that something failed. */
const marker = /\[(?:(?:closes )?m[1-9][0-9]*|reply:ask(?: W[1-9][0-9]*)?(?: failed)?|reply:info|reply:card)\]/;
export const MARKERS = new RegExp(String.raw`^\s*(?:,\s*)?(?:${marker.source}[ \t]*,?\s*)+`, "u");

const lineMarkers = new RegExp(String.raw`^([ \t]*)(?:${marker.source}[ \t]*,?[ \t]*)+`, "gmu");

/** What can be shown so far. Hold a possible mark at the start of the last line until the next chunk settles it. */
export function streamWords(text: string): string {
  const words = text.replace(lineMarkers, "$1");
  const last = words.slice(words.lastIndexOf("\n") + 1).trimStart();
  if (!last.startsWith("[")) return words;
  const partial = ["[reply:ask]", "[reply:info]", "[reply:card]", "[closes m"].some((mark) => mark.startsWith(last)) ||
    /^\[(?:closes )?m(?:[1-9][0-9]*)?$/.test(last) ||
    /^\[reply:ask (?:W(?:[1-9][0-9]*)?(?: [a-z]*)?|[a-z]*)$/.test(last);
  return partial ? words.slice(0, -last.length) : words;
}
