// The markdown a chat bubble shows, parsed to a small tree the Markdown component draws: paragraphs (their line breaks
// kept, as a chat writes them), headings, fenced code, quotes, lists, rules and tables; in a line, `code`, **strong**,
// *emphasis*, ~~strikes~~ and links, written or bare (a report's `artifact:<name>` too). A link opens only on the web or in mail: any other scheme stays
// text. Anything else is text as written. Pure, so it is unit-tested.

import { ARTIFACT_TARGET } from "../../desktop/src/shared/artifactTarget";
import { blockText } from "../../desktop/src/shared/blockText";

export type Inline =
  | { readonly t: "text"; readonly text: string }
  | { readonly t: "code"; readonly text: string }
  | { readonly t: "strong" | "em" | "del"; readonly children: readonly Inline[] }
  | { readonly t: "link"; readonly url: string; readonly children: readonly Inline[] }
  // A person fleetd names in its line (`[Ada](person:p_1)`): their name, as written, never read for ids.
  | { readonly t: "person"; readonly text: string };

export type Block =
  | { readonly t: "p"; readonly inline: readonly Inline[] }
  | { readonly t: "h"; readonly level: number; readonly inline: readonly Inline[] }
  | { readonly t: "code"; readonly lang?: string; readonly text: string }
  | { readonly t: "quote"; readonly blocks: readonly Block[] }
  | { readonly t: "list"; readonly ordered: boolean; readonly start: number; readonly items: ReadonlyArray<readonly Inline[]> }
  | { readonly t: "hr" }
  | { readonly t: "table"; readonly header: ReadonlyArray<readonly Inline[]>; readonly rows: ReadonlyArray<ReadonlyArray<readonly Inline[]>> };

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([\w+-]*)/u;
const HEADING = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/u;
const RULE = /^ {0,3}([-*_])(\s*\1){2,}\s*$/u;
const BULLET = /^ {0,3}[-*+]\s+(.*)$/u;
const NUMBERED = /^ {0,3}(\d{1,9})[.)]\s+(.*)$/u;
const QUOTE = /^ {0,3}>\s?(.*)$/u;
const TABLE_RULE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/u;

const isBlank = (line: string): boolean => line.trim() === "";

const cells = (line: string): string[] => {
  const inner = line.trim().replace(/^\|/u, "").replace(/\|$/u, "");
  return inner.split(/(?<!\\)\|/u).map((c) => c.trim());
};

/** A line that starts a block of its own, so ends a paragraph. */
const startsBlock = (line: string, next: string | undefined): boolean =>
  FENCE.test(line) ||
  HEADING.test(line) ||
  RULE.test(line) ||
  BULLET.test(line) ||
  NUMBERED.test(line) ||
  QUOTE.test(line) ||
  (line.includes("|") && next !== undefined && TABLE_RULE.test(next) && next.includes("-"));

// Bounded LRU caches:
// 1. Full document cache eliminates 4-5x redundant parses per bubble (partBubble, Markdown, bubbleActions, spokenText, linkUrls).
// 2. Per-block cache returns identical Block references for completed blocks above a live streaming block, letting memo(BlockView) bail out in O(1).
const DOC_CACHE_MAX = 500;
const BLOCK_CACHE_MAX = 1000;
const docCache = new Map<string, Block[]>();
const blockCache = new Map<string, Block>();

const getBlockCached = (key: string, make: () => Block): Block => {
  const hit = blockCache.get(key);
  if (hit !== undefined) return hit;
  const made = make();
  if (blockCache.size >= BLOCK_CACHE_MAX) {
    // Drop oldest quarter to keep amortized eviction O(1) without clearing active chat blocks.
    let drop = BLOCK_CACHE_MAX >> 2;
    for (const k of blockCache.keys()) {
      blockCache.delete(k);
      if (--drop <= 0) break;
    }
  }
  blockCache.set(key, made);
  return made;
};

const HR_BLOCK: Block = { t: "hr" };

export const parseMarkdown = (source: string): Block[] => {
  const hit = docCache.get(source);
  if (hit !== undefined) {
    docCache.delete(source);
    docCache.set(source, hit);
    return hit;
  }
  const normalized = source.includes("\r") ? source.replace(/\r\n?/gu, "\n") : source;
  const lines = normalized.split("\n");
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (isBlank(line)) {
      i++;
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence !== null) {
      const marker = fence[1] ?? "```";
      const body: string[] = [];
      i++;
      while (i < lines.length && !(lines[i] ?? "").trim().startsWith(marker)) body.push(lines[i++] ?? "");
      i++;
      const lang = fence[2] ?? "";
      const text = body.join("\n");
      blocks.push(getBlockCached(`c\0${lang}\0${text}`, () => (lang === "" ? { t: "code", text } : { t: "code", lang, text })));
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading !== null) {
      const level = (heading[1] ?? "#").length;
      const body = heading[2] ?? "";
      blocks.push(getBlockCached(`h\0${String(level)}\0${body}`, () => ({ t: "h", level, inline: parseInline(body) })));
      i++;
      continue;
    }
    if (RULE.test(line)) {
      blocks.push(HR_BLOCK);
      i++;
      continue;
    }
    if (QUOTE.test(line)) {
      const body: string[] = [];
      while (i < lines.length && QUOTE.test(lines[i] ?? "")) body.push(QUOTE.exec(lines[i++] ?? "")?.[1] ?? "");
      const joined = body.join("\n");
      blocks.push(getBlockCached(`q\0${joined}`, () => ({ t: "quote", blocks: parseMarkdown(joined) })));
      continue;
    }
    const next = lines[i + 1];
    if (line.includes("|") && next !== undefined && TABLE_RULE.test(next) && next.includes("-")) {
      const start = i;
      i += 2;
      while (i < lines.length && (lines[i] ?? "").includes("|") && !isBlank(lines[i] ?? "")) i++;
      const raw = lines.slice(start, i).join("\n");
      blocks.push(
        getBlockCached(`t\0${raw}`, () => {
          const header = cells(lines[start] ?? "").map(parseInline);
          const rows: Inline[][][] = [];
          for (let r = start + 2; r < i; r++) rows.push(cells(lines[r] ?? "").map(parseInline));
          return { t: "table", header, rows };
        }),
      );
      continue;
    }
    const ordered = NUMBERED.exec(line);
    if (ordered !== null || BULLET.test(line)) {
      const pattern = ordered !== null ? NUMBERED : BULLET;
      const startLine = i;
      const items: string[] = [];
      while (i < lines.length) {
        const l = lines[i] ?? "";
        const m = pattern.exec(l);
        if (m !== null) items.push((ordered !== null ? m[2] : m[1]) ?? "");
        else if (!isBlank(l) && /^\s{2,}/u.test(l) && items.length > 0) items[items.length - 1] += `\n${l.trim()}`;
        else break;
        i++;
      }
      const raw = lines.slice(startLine, i).join("\n");
      const isOrdered = ordered !== null;
      const startNum = ordered === null ? 1 : Number(ordered[1]);
      blocks.push(getBlockCached(`l\0${isOrdered ? "1" : "0"}\0${raw}`, () => ({ t: "list", ordered: isOrdered, start: startNum, items: items.map(parseInline) })));
      continue;
    }
    const para: string[] = [line];
    i++;
    while (i < lines.length && !isBlank(lines[i] ?? "") && !startsBlock(lines[i] ?? "", lines[i + 1])) para.push(lines[i++] ?? "");
    const joined = para.join("\n");
    blocks.push(getBlockCached(`p\0${joined}`, () => ({ t: "p", inline: parseInline(joined) })));
  }
  if (docCache.size >= DOC_CACHE_MAX) {
    const oldest = docCache.keys().next().value;
    if (oldest !== undefined) docCache.delete(oldest);
  }
  docCache.set(source, blocks);
  return blocks;
};

const SAFE_URL = /^(https?:\/\/|mailto:)/iu;
// An artifact link (`[Title](artifact:<name>)`) opens it in the chat's Artifacts (ui/Markdown's ArtifactLinks).
const ARTIFACT_URL = /^artifact:[a-z0-9]/u;
// Sticky (y) regexes scan directly from index i in O(match) without slicing the remaining string on every character.
const BARE_URL_Y = /https?:\/\/[^\s<>]+/iuy;
// A bare report reference (`artifact:<name>[@<version>]`, not inside a word, a path or a link): a link too, its words
// in the code voice, as on the desktop (shared/artifactTarget.ts BARE_ARTIFACT).
const BARE_ARTIFACT_Y = new RegExp(`artifact:${ARTIFACT_TARGET}(?![\\w/@-])`, "uy");
const PERSON_MENTION_Y = /\[((?:\\[\\[\]]|[^\\[\]\n])*)\]\(person:[\w-]*\)/uy;
const LINK_Y = /\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/uy;
const AUTO_Y = /<(https?:\/\/[^\s>]+|mailto:[^\s>]+)>/iuy;
const NOT_BEFORE_ARTIFACT = /[\w/:.(<[-]/u;
const ESCAPABLE = /[\\`*_~[\]()#>|-]/u;
const WS = /\s/u;
const WORD_CHAR = /[\p{L}\p{N}]/u;
/** Trailing punctuation that ends a sentence, not the URL; a ")" stays when the URL opened one. */
const trimUrl = (url: string): string => {
  let u = url.replace(/[.,;:!?'"]+$/u, "");
  while (u.endsWith(")") && (u.match(/\(/gu)?.length ?? 0) < (u.match(/\)/gu)?.length ?? 0)) u = u.slice(0, -1).replace(/[.,;:!?'"]+$/u, "");
  return u;
};

const wordChar = (c: string | undefined): boolean => c !== undefined && WORD_CHAR.test(c);

const isSpecialInline = (code: number): boolean =>
  code === 92 /* \ */ ||
  code === 96 /* ` */ ||
  code === 42 /* * */ ||
  code === 95 /* _ */ ||
  code === 126 /* ~ */ ||
  code === 91 /* [ */ ||
  code === 60 /* < */ ||
  code === 97 /* a */ ||
  code === 104 /* h */ ||
  code === 72 /* H */;

export const parseInline = (source: string): Inline[] => {
  const len = source.length;
  if (len === 0) return [];
  const out: Inline[] = [];
  let text = "";
  const flush = () => {
    if (text !== "") out.push({ t: "text", text });
    text = "";
  };
  let i = 0;
  while (i < len) {
    // Fast scan across plain prose until the next potential inline token character (O(L) total, zero per-char slicing).
    const plainStart = i;
    while (i < len && !isSpecialInline(source.charCodeAt(i))) i++;
    if (i > plainStart) text += source.slice(plainStart, i);
    if (i >= len) break;

    const c = source[i]!;
    if (c === "\\" && i + 1 < len && ESCAPABLE.test(source[i + 1]!)) {
      text += source[i + 1]!;
      i += 2;
      continue;
    }
    if (c === "`") {
      let tickEnd = i + 1;
      while (tickEnd < len && source.charCodeAt(tickEnd) === 96) tickEnd++;
      const ticks = source.slice(i, tickEnd);
      const end = source.indexOf(ticks, tickEnd);
      if (end > i) {
        flush();
        out.push({ t: "code", text: source.slice(tickEnd, end).replace(/^ (.+) $/u, "$1") });
        i = end + ticks.length;
        continue;
      }
    }
    const pair =
      c === "*" && source.charCodeAt(i + 1) === 42
        ? "**"
        : c === "_" && source.charCodeAt(i + 1) === 95
          ? "__"
          : c === "~" && source.charCodeAt(i + 1) === 126
            ? "~~"
            : null;
    if (pair !== null && !WS.test(source[i + 2] ?? " ")) {
      const end = source.indexOf(pair, i + 2);
      if (end > i + 2 && !WS.test(source[end - 1] ?? " ") && (pair !== "__" || (!wordChar(source[i - 1]) && !wordChar(source[end + 2])))) {
        flush();
        out.push({ t: pair === "~~" ? "del" : "strong", children: parseInline(source.slice(i + 2, end)) });
        i = end + 2;
        continue;
      }
    }
    if ((c === "*" || c === "_") && !WS.test(source[i + 1] ?? " ") && source[i + 1] !== c && (c === "*" || !wordChar(source[i - 1]))) {
      let end = source.indexOf(c, i + 1);
      while (end > 0 && source[end + 1] === c) end = source.indexOf(c, end + 2);
      if (end > i + 1 && !WS.test(source[end - 1] ?? " ") && (c === "*" || !wordChar(source[end + 1]))) {
        flush();
        out.push({ t: "em", children: parseInline(source.slice(i + 1, end)) });
        i = end + 1;
        continue;
      }
    }
    if (c === "[") {
      PERSON_MENTION_Y.lastIndex = i;
      const person = PERSON_MENTION_Y.exec(source);
      if (person !== null) {
        flush();
        out.push({ t: "person", text: (person[1] ?? "").replace(/\\([\\[\]])/gu, "$1") });
        i += person[0].length;
        continue;
      }
      LINK_Y.lastIndex = i;
      const link = LINK_Y.exec(source);
      if (link !== null) {
        const url = link[2] ?? "";
        flush();
        const children = parseInline(link[1] ?? "");
        out.push(...(SAFE_URL.test(url) || ARTIFACT_URL.test(url) ? [{ t: "link", url, children } as const] : children));
        i += link[0].length;
        continue;
      }
    }
    if (c === "<") {
      AUTO_Y.lastIndex = i;
      const auto = AUTO_Y.exec(source);
      if (auto !== null) {
        flush();
        const url = auto[1] ?? "";
        out.push({ t: "link", url, children: [{ t: "text", text: url.replace(/^mailto:/iu, "") }] });
        i += auto[0].length;
        continue;
      }
    }
    if (c === "a" && source.startsWith("artifact:", i) && !NOT_BEFORE_ARTIFACT.test(source[i - 1] ?? " ")) {
      BARE_ARTIFACT_Y.lastIndex = i;
      const bare = BARE_ARTIFACT_Y.exec(source);
      if (bare !== null) {
        flush();
        out.push({ t: "link", url: bare[0], children: [{ t: "code", text: bare[0] }] });
        i += bare[0].length;
        continue;
      }
    }
    if ((c === "h" || c === "H") && (source.charCodeAt(i + 1) === 116 || source.charCodeAt(i + 1) === 84) && !wordChar(source[i - 1])) {
      BARE_URL_Y.lastIndex = i;
      const bare = BARE_URL_Y.exec(source);
      if (bare !== null) {
        const url = trimUrl(bare[0]);
        flush();
        out.push({ t: "link", url, children: [{ t: "text", text: url }] });
        i += url.length;
        continue;
      }
    }
    text += c;
    i++;
  }
  flush();
  return out;
};

/** The inline tree as plain text: a chats list's preview. */
export const plainText = (inline: readonly Inline[]): string =>
  inline.map((n) => (n.t === "text" || n.t === "code" || n.t === "person" ? n.text : plainText(n.children))).join("");

/** The words for a lead's block that didn't show and holds no words to show instead (`blockText`): never its JSON. */
export const UNSHOWN = "Couldn't show this";

/** A fence of a lead's block: a part with a block shows it, so one that reaches markdown didn't show. */
export const isBlockFence = (b: Block): boolean => b.t === "code" && b.lang === "fleetd-block";

/**
 * How a code block draws: as code; in a lead's or agent's words (`blocks`), a fleetd-block fence as its words in plain
 * lines (`blockText`: a table's rows, a chart's numbers) once the message is final, or the "couldn't show this" chip
 * when it holds none; while the reply still streams in, as a quiet placeholder, since the block may still be arriving
 * and the hub decides once the message is final. A person's fence is code they wrote.
 */
export const fenceView = (b: Block, { streaming = false, blocks }: { streaming?: boolean; blocks: boolean }): "code" | "words" | "unshown" | "pending" =>
  !blocks || !isBlockFence(b) ? "code" : streaming ? "pending" : b.t === "code" && blockText(b.text) !== undefined ? "words" : "unshown";

/** A message's markdown as one line of plain text, for a preview: "**Done**: see `x`" → "Done: see x". */
export const previewText = (source: string, fences: { streaming?: boolean; blocks: boolean }): string =>
  parseMarkdown(source)
    .map((b): string => {
      switch (b.t) {
        case "p":
        case "h":
          return plainText(b.inline);
        case "code":
          // As the bubble draws it: a block still arriving says nothing yet.
          return { code: b.text, words: blockText(b.text) ?? "", unshown: UNSHOWN, pending: "" }[fenceView(b, fences)];
        case "quote":
          return b.blocks.map((q) => (q.t === "p" ? plainText(q.inline) : "")).join(" ");
        case "list":
          return b.items.map(plainText).join(", ");
        case "table":
          return b.header.map(plainText).join(", ");
        case "hr":
          return "";
      }
    })
    .join(" ")
    .replace(/\s+/gu, " ")
    .trim();

/** The links in a message's markdown, in order, outside its code: each `url` once, with its words as plain text. */
export const linkUrls = (source: string): Array<{ url: string; words: string }> => {
  const urls: Array<{ url: string; words: string }> = [];
  const inline = (nodes: readonly Inline[]): void => {
    for (const n of nodes) {
      if (n.t === "link") {
        if (!urls.some((u) => u.url === n.url)) urls.push({ url: n.url, words: plainText(n.children) });
      } else if (n.t === "strong" || n.t === "em" || n.t === "del") inline(n.children);
    }
  };
  const block = (b: Block): void => {
    if (b.t === "p" || b.t === "h") inline(b.inline);
    else if (b.t === "quote") b.blocks.forEach(block);
    else if (b.t === "list") b.items.forEach(inline);
    else if (b.t === "table") [b.header, ...b.rows].forEach((row) => row.forEach(inline));
  };
  parseMarkdown(source).forEach(block);
  return urls;
};
