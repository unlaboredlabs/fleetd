// A message as the bubbles it shows, and what you add to a lead's bubble: a reply. Pure.
//
// A lead message the hub split (`parts`) is one bubble per part, a block where the part has one this build knows;
// any other text is one bubble. A reply travels as plain chat text, a one-line quote of the bubble then a blank line,
// so every client (the CLI too) shows it as it is, and names the bubble (`replyTo`), which the lead reads whole.
import { blockText } from "../../../shared/blockText";
import type { ChatAnswers, ChatBlock } from "../../../shared/contracts";
import { CONNECT_LABELS, connectAsk, connectedLine } from "../../../shared/contracts/connectAsk";
import type { ChatItem } from "../../src/data/chat";

/** The block schema this build reads (the hub's BLOCK_VERSION). A newer one shows as its text. */
export const BLOCK_VERSION = 1;

export type Bubble =
  | { readonly kind: "text"; readonly key: string; readonly text: string }
  | { readonly kind: "block"; readonly key: string; readonly block: ChatBlock; readonly text: string };

const KINDS = new Set(["chart", "table", "diff", "pr", "agent", "checklist", "image", "clip", "file", "ask", "preview"]);

const isStrings = (v: unknown): v is readonly string[] => Array.isArray(v) && v.every((x) => typeof x === "string");

/**
 * Whether this build can draw the block: a kind and version it knows, with the fields its renderer reads. The hub
 * checked it against its own schema, but a newer hub's schema may differ, and a block that fails here shows as text.
 */
export function readable(block: ChatBlock): boolean {
  if (block.v !== BLOCK_VERSION || !KINDS.has(block.kind)) return false;
  switch (block.kind) {
    case "chart":
      return (
        isStrings(block.x) &&
        block.x.length > 0 &&
        Array.isArray(block.series) &&
        block.series.length > 0 &&
        block.series.every((s) => Array.isArray(s.values) && s.values.length === block.x.length && s.values.every(Number.isFinite))
      );
    case "table":
      return isStrings(block.columns) && Array.isArray(block.rows) && block.rows.every(isStrings);
    case "diff":
      return (block.files !== undefined) !== (block.pr !== undefined) && (block.files ?? []).every((f) => typeof f.path === "string" && isStrings(f.hunks));
    case "pr":
      return typeof block.repo === "string" && Number.isInteger(block.number);
    case "agent":
      return (block.taskId !== undefined) !== (block.threadRef !== undefined);
    case "checklist":
      return Array.isArray(block.items) && block.items.every((i) => typeof i.text === "string");
    case "image":
    case "clip":
    case "file":
      return typeof block.attachmentId === "string";
    case "ask":
      return typeof block.question === "string" && (block.options === undefined || (isStrings(block.options) && block.options.length > 0)) && (block.connect === undefined || block.connect in CONNECT_LABELS) && (block.repo === undefined || typeof block.repo === "string");
    case "preview":
      return typeof block.name === "string" && /^[a-z0-9]{12}$/.test(block.name);
  }
  return false;
}

const bubblesCache = new WeakMap<ChatItem, readonly Bubble[]>();

/** The bubbles of a message, in order; none while it streams (the typing bubble stands in). */
export function bubblesOf(item: ChatItem): readonly Bubble[] {
  if (item.state === "streaming") return [];
  const cached = bubblesCache.get(item);
  if (cached !== undefined) return cached;
  const parts = item.message?.parts;
  let out: readonly Bubble[];
  if (parts === undefined || parts.length === 0) {
    // Files sent with no words, still uploading: their names stand for them, as code so none reads as markdown.
    const text = item.text.trim() === "" ? (item.names ?? []).map((n) => `\`${n.replaceAll("`", "'")}\``).join(", ") : item.text;
    out = text === "" ? [] : [{ kind: "text", key: "0", text }];
  } else {
    const list: Bubble[] = [];
    parts.forEach((p, n) => {
      const text = item.text.slice(p.start, p.end).trim();
      if (p.block !== undefined && readable(p.block)) list.push({ kind: "block", key: String(n), block: p.block, text });
      else if (text !== "") list.push({ kind: "text", key: String(n), text });
    });
    out = list;
  }
  bubblesCache.set(item, out);
  return out;
}

/**
 * The person's message a lead bubble answers, where the hub set one (it does only when that message isn't the person's
 * latest before the reply): the part's, or the message's own for a message of one bubble.
 */
export function answersOf(item: ChatItem, key: string): ChatAnswers | undefined {
  const m = item.message;
  if (item.author !== "lead" || m === undefined) return undefined;
  return m.parts === undefined || m.parts.length === 0 ? (key === "0" ? m.answers : undefined) : m.parts[Number(key)]?.answers;
}

/**
 * A bubble that is only a lead's block that didn't show (its fence as written) and holds no words to show instead
 * (`blockText`): its chip stands alone, unbubbled. One with words shows them in its bubble.
 */
export function unshownOnly(text: string): boolean {
  const lines = text.trim().split("\n");
  const fences = lines.filter((l) => FENCE_LINE.test(l)).length;
  const closed = lines.length > 1 && /^ {0,3}(`{3,}|~{3,})\s*$/.test(lines.at(-1) ?? "");
  const only = /^(`{3,}|~{3,})[ \t]*fleetd-block[ \t]*$/.test(lines[0] ?? "") && (fences === 1 || (fences === 2 && closed));
  return only && blockText(lines.slice(1, closed ? -1 : undefined).join("\n")) === undefined;
}
const FENCE_LINE = /^ {0,3}(`{3,}|~{3,})/;

/** Whether a lead's bubble may be a question the inbox knows, so its card is asked for (inbox/InboxPanel.tsx). */
export const mayAsk = (item: ChatItem, b: Bubble): boolean => {
  if (b.kind === "block") return b.block.kind === "ask" && connectAsk(b.block) === undefined;
  return item.message?.parts?.[Number(b.key)]?.reply === "ask" || /[?？]/u.test(b.text);
};

/** Blocks that take the column's width rather than a bubble's. */
export const isWide = (b: Bubble): boolean => b.kind === "block" && (b.block.kind === "chart" || b.block.kind === "table" || b.block.kind === "diff" || b.block.kind === "ask" || b.block.kind === "preview");

// ---- replies ----

const QUOTE_MAX = 90;

/** A bubble's first line as plain words, for its quote: markdown marks and fences out, cut to a line. */
export function quoteOf(text: string): string {
  const line =
    text
      .replace(/```[\s\S]*?(```|$)/g, " ")
      .split("\n")
      .map((l) =>
        l
          .replace(/^\s{0,3}(#{1,6}\s+|>\s?|[-*+]\s+|\d{1,2}[.)]\s+)/, "")
          .replace(/[*_~`]/g, "")
          .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
          .trim(),
      )
      .find((l) => l !== "") ?? "";
  return line.length > QUOTE_MAX ? `${line.slice(0, QUOTE_MAX - 1).trimEnd()}…` : line;
}

/** Your words as a reply to a bubble: its quote, a blank line, then what you wrote. */
export const replyText = (quote: string, text: string): string => `> ${quote}\n\n${text}`;

/** A message that replies to a bubble: the quote and the words under it. Undefined for any other text. */
export function replyOf(text: string): { readonly quote: string; readonly body: string } | undefined {
  const m = /^> ([^\n]+)\n\n(?!>)([\s\S]*\S[\s\S]*)$/.exec(text);
  if (m === null) return undefined;
  return { quote: m[1] ?? "", body: m[2] ?? "" };
}

/** The bubble a quote names: the newest lead bubble before `before` whose first line it is. */
export function quoted(items: readonly ChatItem[], before: number, quote: string): string | undefined {
  const words = quote.endsWith("…") ? quote.slice(0, -1) : quote;
  for (let n = before - 1; n >= 0; n--) {
    const item = items[n];
    if (item === undefined || item.author !== "lead" || item.kind !== "message") continue;
    if (bubblesOf(item).some((b) => b.kind === "text" && quoteOf(b.text).startsWith(words))) return item.id;
  }
  return undefined;
}

// ---- asks ----

export function askAnswer(items: readonly ChatItem[], at: number, part: number, options: readonly string[] | undefined): string | undefined {
  const ask = items[at];
  const own = ask?.message?.parts?.[part];
  const service = own?.block?.kind === "ask" ? own.block.connect : undefined;
  if (own?.dismissed) return own.connected && service !== undefined ? connectedLine(service) : "Closed";
  // Words don't connect it: its button stays until it is connected or dismissed.
  if (service !== undefined) return undefined;
  const who = ask?.message?.for?.personId;
  const labels = options ?? ["Approve", "Deny"];
  for (let n = at + 1; n < items.length; n++) {
    const item = items[n];
    if (item?.author !== "human" || item.state === "failed" || item.message?.history) continue;
    const target = item.message?.replyTo ?? item.replyTo;
    if (!target) {
      if (who === undefined || item.message?.person?.personId === who) return "Answered";
      continue;
    }
    if (target.messageId !== ask?.id || target.part !== part) continue;
    const words = (replyOf(item.text)?.body ?? item.text).trim();
    const hit = labels.find((l) => l.toLowerCase() === words.toLowerCase());
    return hit === undefined ? "Answered" : `You answered: ${hit}`;
  }
  return undefined;
}
