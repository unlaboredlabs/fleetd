import type { HighlighterCore } from "shiki/core";
import { afterFirstPaint } from "../lib/idle";

/**
 * Shiki, loaded on first use and shared. It runs the JavaScript regex engine, so the renderer needs no
 * WebAssembly (the CSP stays strict), and one css-variables theme, so the same tokens serve light and dark.
 * Grammars load per language on demand; tokens are cached so re-renders and remounts never re-highlight. Shiki loads
 * once the app has painted: a code block shows plain until its tokens land, so the start never waits on it.
 */

const LANGS = {
  typescript: () => import("shiki/langs/typescript.mjs"),
  tsx: () => import("shiki/langs/tsx.mjs"),
  javascript: () => import("shiki/langs/javascript.mjs"),
  jsx: () => import("shiki/langs/jsx.mjs"),
  json: () => import("shiki/langs/json.mjs"),
  rust: () => import("shiki/langs/rust.mjs"),
  shellscript: () => import("shiki/langs/shellscript.mjs"),
  toml: () => import("shiki/langs/toml.mjs"),
  yaml: () => import("shiki/langs/yaml.mjs"),
  markdown: () => import("shiki/langs/markdown.mjs"),
  python: () => import("shiki/langs/python.mjs"),
  go: () => import("shiki/langs/go.mjs"),
  css: () => import("shiki/langs/css.mjs"),
  html: () => import("shiki/langs/html.mjs"),
  sql: () => import("shiki/langs/sql.mjs"),
  diff: () => import("shiki/langs/diff.mjs"),
} as const;

export type CodeLang = keyof typeof LANGS;

const ALIASES: Record<string, CodeLang> = {
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  rs: "rust",
  sh: "shellscript",
  bash: "shellscript",
  zsh: "shellscript",
  shell: "shellscript",
  console: "shellscript",
  yml: "yaml",
  md: "markdown",
  py: "python",
  htm: "html",
  patch: "diff",
};

/** The grammar for a fence tag or a file extension, or null for plain text. */
export function resolveLang(tag: string | undefined | null): CodeLang | null {
  if (!tag) return null;
  const t = tag.trim().toLowerCase();
  if (Object.hasOwn(LANGS, t)) return t as CodeLang;
  return Object.hasOwn(ALIASES, t) ? (ALIASES[t] ?? null) : null;
}

/** The grammar for a file path, by extension. */
export function langForPath(path: string): CodeLang | null {
  const name = path.split("/").pop() ?? "";
  const dot = name.lastIndexOf(".");
  return dot > 0 ? resolveLang(name.slice(dot + 1)) : null;
}

let core: Promise<HighlighterCore> | null = null;
const loaded = new Map<CodeLang, Promise<void>>();
const THEME = "fleetd";

function highlighter(): Promise<HighlighterCore> {
  core ??= (async () => {
    await afterFirstPaint();
    const [{ createHighlighterCore, createCssVariablesTheme }, { createJavaScriptRegexEngine }] = await Promise.all([
      import("shiki/core"),
      import("shiki/engine/javascript"),
    ]);
    return createHighlighterCore({
      themes: [createCssVariablesTheme({ name: THEME, variablePrefix: "--shiki-", fontStyle: true })],
      langs: [],
      engine: createJavaScriptRegexEngine(),
    });
  })();
  return core;
}

function ensureLang(h: HighlighterCore, lang: CodeLang): Promise<void> {
  let p = loaded.get(lang);
  if (!p) {
    p = LANGS[lang]().then((m) => h.loadLanguage(m.default));
    loaded.set(lang, p);
  }
  return p;
}

export interface Token {
  content: string;
  color: string | undefined;
  italic: boolean;
}
export type Tokens = Token[][];

/** The colour of a token in no scope of its own: the text's, which a block's own colour already is. */
export const PLAIN = "var(--shiki-foreground)";

/**
 * A line's tokens with each run that looks alike as one: a token in the colour and style of the one before it, or only
 * white space, which shows no colour, joins it. A grammar splits a TypeScript line into about 27 tokens, a span each,
 * and about 19 once joined: the same text in the same colours, in fewer elements.
 */
export function joinTokens(line: readonly { content: string; color?: string | undefined; fontStyle?: number | undefined }[]): Token[] {
  const out: Token[] = [];
  for (const t of line) {
    // fontStyle is a bit set; bit 1 is italic.
    const italic = ((t.fontStyle ?? 0) & 1) === 1;
    const last = out.at(-1);
    if (last !== undefined && ((last.color === t.color && last.italic === italic) || t.content.trim() === "")) last.content += t.content;
    else out.push({ content: t.content, color: t.color, italic });
  }
  // A line that starts with white space: it joins the token after it, as nothing before it shows.
  const [first, second] = out;
  if (first !== undefined && second !== undefined && first.content.trim() === "") {
    second.content = first.content + second.content;
    out.shift();
  }
  return out;
}

/**
 * Each block's tokens are its own task, one after another: a chat opened with ten code blocks tokenizes them over ten
 * short tasks, plain text showing meanwhile, rather than in one long one that holds up a scroll or a key.
 */
let turn: Promise<unknown> = Promise.resolve();
const nextTask = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/*
 * Tokenizing runs on the main thread, and a TextMate grammar on one very long line (minified code, base64, a
 * one-line lockfile) can take tens of seconds. So lines past MAX_LINE stay plain, and a block past the size caps
 * is not highlighted at all.
 */
export const MAX_LINE = 1000;
export const MAX_CHARS = 100_000;
export const MAX_LINES = 5000;

/** Whether a block is small enough to highlight. */
export function canHighlight(code: string): boolean {
  if (code.length > MAX_CHARS) return false;
  let lines = 1;
  for (let i = code.indexOf("\n"); i !== -1; i = code.indexOf("\n", i + 1)) if (++lines > MAX_LINES) return false;
  return true;
}

/** A small LRU of highlighted blocks, keyed by language and text. */
const CACHE_MAX = 300;
const cache = new Map<string, Tokens>();

export function cachedTokens(code: string, lang: CodeLang): Tokens | undefined {
  const key = `${lang}\u0000${code}`;
  const hit = cache.get(key);
  if (hit) {
    cache.delete(key);
    cache.set(key, hit);
  }
  return hit;
}

const isAborted = (signal?: { readonly aborted: boolean }): boolean => signal?.aborted === true;

/** Tokens for a block, or null when it is too big to highlight (render it plain) or cancelled before running. */
export async function highlight(code: string, lang: CodeLang, signal?: { readonly aborted: boolean }): Promise<Tokens | null> {
  if (!canHighlight(code)) return null;
  const hit = cachedTokens(code, lang);
  if (hit) return hit;
  if (isAborted(signal)) return null;
  const h = await highlighter();
  if (isAborted(signal)) return null;
  await ensureLang(h, lang);
  if (isAborted(signal)) return null;
  const mine = turn.then(nextTask);
  turn = mine;
  await mine;
  if (isAborted(signal)) return null;
  const again = cachedTokens(code, lang);
  if (again) return again;
  const tokens = h.codeToTokensBase(code, { lang, theme: THEME, tokenizeMaxLineLength: MAX_LINE, tokenizeTimeLimit: 500 }).map(joinTokens);
  cache.set(`${lang}\u0000${code}`, tokens);
  if (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  return tokens;
}
