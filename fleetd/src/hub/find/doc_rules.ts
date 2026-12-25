// The words a report or a file is found by, with no hub behind them, so fleetd's cloud finds them exactly as a hub does:
// a report's text without its Markdown or HTML, a file's text where the workspace can read it, and a hit's line.
import type { ArtifactFormat, AttachmentMime } from "../../shared/contracts.ts";
import { fold, hitText, marksOf, plainText, type Term } from "../chat/find_rules.ts";
import { DOCX, PPTX, XLSX } from "../intake/mime.ts";
import { officeText } from "../intake/office.ts";

/** The characters of a report's or a file's text the index holds: a long book's worth. */
export const DOC_TEXT_MAX = 200_000;

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", pound: "£", euro: "€" };

/** An HTML page's words: no scripts, styles or tags. */
function htmlText(html: string): string {
  return html
    .replace(/<!--[\s\S]*?(?:-->|$)/gu, " ")
    .replace(/<(script|style|template|svg)\b[\s\S]*?(?:<\/\1\s*>|$)/giu, " ")
    .replace(/<[^<>]*>/gu, " ")
    .replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]{2,6}));/giu, (all, dec?: string, hex?: string, name?: string) => {
      if (name !== undefined) return ENTITIES[name.toLowerCase()] ?? all;
      const code = dec !== undefined ? Number(dec) : Number.parseInt(hex!, 16);
      return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : " ";
    });
}

/** A report's words as its reader sees them, a chart's or a table block's labels included. */
export function reportText(format: ArtifactFormat, content: string): string {
  // Room for the markup around the words that are kept.
  const source = content.slice(0, DOC_TEXT_MAX * 5);
  const text =
    format === "html"
      ? htmlText(source)
      : plainText(source.replace(/^(`{3,})(chart|stats|heatmap|diagram|checks)\b[^\n]*\n([\s\S]*?)^\1/gmu, (_all, _fence: string, _kind: string, json: string) => json.replace(/[{}[\]":,]+/gu, " ")));
  return text.replace(/[ \t]+/gu, " ").replace(/\s*\n\s*/gu, "\n").trim().slice(0, DOC_TEXT_MAX);
}

/** Whether a file of this type has words the workspace can read: text, a table, or an Office document. */
export const hasText = (mime: AttachmentMime) => mime === "text/plain" || mime === "text/csv" || mime === DOCX || mime === XLSX || mime === PPTX;

/** A file's words, empty for one with none the workspace can read (an image, a PDF): that one is found by its name. */
export async function fileText(mime: AttachmentMime, bytes: Uint8Array): Promise<string> {
  if (!hasText(mime)) return "";
  const text =
    mime === "text/plain" || mime === "text/csv"
      ? new TextDecoder().decode(bytes.subarray(0, DOC_TEXT_MAX * 4))
      : ((await officeText(mime, bytes).catch(() => undefined)) ?? "");
  return text.replaceAll("\0", " ").slice(0, DOC_TEXT_MAX);
}

/** How much of a text is looked at at once for its first match, and how much of it again with the next piece. */
const WINDOW = 2_000;
const OVERLAP = 400;

/** The line of `text` around its first match, as a message's hit shows one; undefined when no term is in it. */
export function docLine(text: string, terms: Term[]): { text: string; marks: [number, number][] } | undefined {
  for (let at = 0; at < text.length; at += WINDOW - OVERLAP) {
    const piece = text.slice(at, at + WINDOW);
    const folded = fold(piece);
    // The first token of a term is in every place the term is: a cheap look before the exact one.
    if (!terms.some((t) => folded.includes(t.tokens[0]!))) continue;
    const line = hitText(piece, undefined, terms);
    if (line.marks.length > 0) return line;
  }
  return undefined;
}

/** Where the terms are in a report's title or a file's name. */
export const titleMarks = (title: string, terms: Term[]) => marksOf(title, terms);
