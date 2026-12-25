// How Settings › Open Source Licences reads and shows a licence text (screens/Licences.tsx).
import { inflateRaw } from "pako";
import { fromBase64 } from "./bytes";
import { decodeUtf8 } from "./hub/inflate";

/** notices.json's licence texts, which scripts/notices.ts keeps compressed (packTexts). */
export const licenceTexts = (packed: string): readonly string[] => JSON.parse(decodeUtf8(inflateRaw(fromBase64(packed)!))) as string[];

/** A licence text with its lines rejoined into paragraphs, as a phone's width wraps them: a line break stays before a
 * blank line, an indented line and a list's item. */
export const flowed = (text: string): string => text.replace(/([^\n])\n(?![\n\s*•-]|\d+[.)] |\(\w\) )/gu, "$1 ");
