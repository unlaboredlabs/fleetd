// What a lead is asking the person, shared by the hub, push and the desktop's “Show” button.
import type { ChatPart } from "./contracts/contracts";

type Question = { part: number; count: number };

/** An explicit ask identifies the questions, not the prose or list of options beside it. Otherwise follow the
 * lead's plain-text convention: questions come last, with recommendations allowed after numbered decisions.
 * Read the whole reply, not each bubble in isolation: an opening question can introduce its own answer. */
export function questionParts(text: string, parts?: readonly ChatPart[]): Question[] {
  const bubbles = parts?.length ? parts : [{ start: 0, end: text.length }];
  const asks = bubbles.flatMap((p, part) => p.block?.kind === "ask" ? [{ part, count: 1 }] : []);
  if (asks.length) return asks;

  const last = bubbles.findLastIndex((p) => p.block === undefined);
  return bubbles.flatMap((p, part) => {
    if (p.block !== undefined) return [];
    const words = text.slice(p.start, p.end).trim();
    if (!words.includes("?") || /^(?:```|~~~)/.test(words)) return [];
    const lines = words.split("\n");
    const numbered = lines.filter((line) => /^\s*\d{1,2}[.)]/.test(line) && line.includes("?")).length;
    if (numbered) return [{ part, count: numbered }];
    const end = lines.at(-1)?.trim() ?? "";
    return part === last && !end.startsWith(">") && end.replace(/[\s*_`)"]+$/u, "").endsWith("?") ? [{ part, count: 1 }] : [];
  });
}
