// Masking a project's secret variables in what its agents' sessions report: every
// exact occurrence of a secret's value, its standard and URL-safe base64, its percent-encoding and its form encoding
// becomes `***NAME***` before the node keeps or sends any of it. A value of several lines is also masked line by
// line (each whole line of MIN_LINE characters or more, PEM armor excepted, and the line without its `=` padding, as
// `cut -d=` leaves it). Any piece of MIN_FRAGMENT characters or more of a value's runs of token characters is masked
// too, wherever it shows (`cut -c1-40`, `head -c`, `grep -o`, a line joined to the next by `tr -d '\n'`): the
// pieces of a run next to each other become one mark. Values under MIN_LEN are left alone. A private key's PEM block
// becomes HIDDEN whoever's it is.
export const MIN_LEN = 4;
export const MIN_LINE = 8;
export const MIN_FRAGMENT = 16;
export const HIDDEN = "[secret hidden]";

/** The characters a fragment is made of: base64's, base64url's and a token's `_`/`-`. A run of them in a value is
 * what a tool cuts a piece of; prose, paths with dots and the `=` padding break it. */
const RUN = /[A-Za-z0-9+/_-]+/g;
const RUN_CHAR = /^[A-Za-z0-9+/_-]+$/;
const HASH_BASE = 131;
/** HASH_BASE ** (MIN_FRAGMENT - 1), mod 2^32: what the character leaving the window weighed. */
const HASH_TOP = Array.from({ length: MIN_FRAGMENT - 1 }).reduce<number>((p) => Math.imul(p, HASH_BASE), 1);
/** The hash of `s`'s first MIN_FRAGMENT characters. */
const hashOf = (s: string) => {
  let h = 0;
  for (let i = 0; i < MIN_FRAGMENT; i++) h = (Math.imul(h, HASH_BASE) + s.charCodeAt(i)) | 0;
  return h;
};

/**
 * Every MIN_FRAGMENT-character window of the secrets' runs, by a rolling hash: text is scanned once, in time linear in
 * its length however many secrets there are, and only a window whose hash matches is compared.
 */
class Fragments {
  readonly #windows = new Map<number, [window: string, shown: string][]>();
  /** The runs themselves, for live text: what may still grow into a fragment. */
  readonly runs: string[] = [];

  get size(): number {
    return this.runs.length;
  }

  add(value: string, shown: string): void {
    for (const [run] of value.matchAll(RUN)) {
      if (run.length < MIN_FRAGMENT || this.runs.includes(run)) continue;
      this.runs.push(run);
      for (let at = 0; at + MIN_FRAGMENT <= run.length; at++) {
        const window = run.slice(at, at + MIN_FRAGMENT);
        const h = hashOf(window);
        const same = this.#windows.get(h);
        if (!same) this.#windows.set(h, [[window, shown]]);
        else if (!same.some(([w]) => w === window)) same.push([window, shown]);
      }
    }
  }

  and(other: Fragments): void {
    for (const run of other.runs) if (!this.runs.includes(run)) this.runs.push(run);
    for (const [h, list] of other.#windows) {
      const same = this.#windows.get(h);
      if (!same) this.#windows.set(h, [...list]);
      else for (const e of list) if (!same.some(([w]) => w === e[0])) same.push(e);
    }
  }

  /** Where `text` shows a piece of a secret: each span, and what it becomes; overlapping and touching windows of one
   * run are one span. */
  spans(text: string): [start: number, end: number, shown: string][] {
    const out: [number, number, string][] = [];
    if (this.#windows.size === 0 || text.length < MIN_FRAGMENT) return out;
    for (const m of text.matchAll(RUN)) {
      const run = m[0];
      if (run.length < MIN_FRAGMENT) continue;
      let h = hashOf(run);
      for (let at = 0; ; at++) {
        const hit = this.#windows.get(h)?.find(([w]) => run.startsWith(w, at));
        if (hit) {
          const start = m.index + at;
          const last = out.at(-1);
          if (last && last[1] >= start) last[1] = start + MIN_FRAGMENT;
          else out.push([start, start + MIN_FRAGMENT, hit[1]]);
        }
        if (at + MIN_FRAGMENT >= run.length) break;
        h = (Math.imul(h - Math.imul(run.charCodeAt(at), HASH_TOP), HASH_BASE) + run.charCodeAt(at + MIN_FRAGMENT)) | 0;
      }
    }
    return out;
  }

  /** Where the end of `text` could still become a fragment as more text comes: the first of its last MIN_FRAGMENT - 1
   * characters that start a piece of a run. */
  opening(text: string): number {
    for (let at = Math.max(0, text.length - (MIN_FRAGMENT - 1)); at < text.length; at++) {
      const tail = text.slice(at);
      if (RUN_CHAR.test(tail) && this.runs.some((r) => r.includes(tail))) return at;
    }
    return text.length;
  }
}

const pemArmor = (line: string) => (line.startsWith("-----BEGIN ") || line.startsWith("-----END ")) && line.endsWith("-----");
// A line break as printed, or as JSON escapes it.
const NL = String.raw`(?:\r?\n|(?:\\r)?\\n)`;
// What a tool may print before each line: indentation (a YAML block), a diff's `-` or `+`, a line number (`cat -n`,
// claude's Read with its arrow, `grep -n`), a file's name and line (`grep -rn`). Its whitespace runs never meet, and
// every run is bounded: an unbounded group over a very long run makes the regex engine give up, which would let the key
// through unmatched.
const WS = String.raw`(?:[ \t]|\\t){0,64}`;
const SP = String.raw`[ \t]{1,64}`;
const MARK = String.raw`(?:[-+]|\d{1,9}(?:→|\t|\\t|:)|[^\s:"\\]{1,256}:\d{1,9}[:-])`;
const PREFIX = String.raw`${WS}(?:${MARK}${WS})?`;
const B64 = "[A-Za-z0-9+/=]";
const KIND = "[A-Z0-9 ]{0,32}";
/** A private key's PEM block: its header, the base64 lines after it (the first of 16 characters or more, so prose
 * that names the header isn't one), each after a line break and what a tool prints before it, or after spaces where
 * `echo $KEY` joined them (16 characters or more there, or the last before the END line), and its END line if the
 * text has it. */
const PRIVATE_KEY = new RegExp(
  [
    String.raw`-----BEGIN ${KIND}PRIVATE KEY-----(?:${SP}|${NL}${PREFIX})${B64}{16,}`,
    String.raw`(?:${NL}${PREFIX}${B64}+|${SP}${B64}{16,}|${SP}${B64}+(?=${SP}-----END ))*`,
    String.raw`(?:(?:${NL}${PREFIX}|${SP})-----END ${KIND}PRIVATE KEY-----)?`,
  ].join(""),
  "g",
);
/** What could still become a private key's block as more text comes: its header so far, or the header with no END
 * after it and, after it, nothing yet, a line's prefix or a base64 run reaching the text's end, or a base64 run of 16
 * characters or more. */
const OPENING = new RegExp(
  String.raw`^-----BEGIN (?:${KIND}-{0,5}|${KIND}PRIVATE KEY-----(?![\s\S]*-----END ${KIND}PRIVATE KEY-----)(?:\s|\\[rnt]){0,64}(?:(?:${MARK}${WS})?(?:${B64}{16,}[\s\S]*|${B64}*)|[^\s:"\\]{1,256}(?::\d{0,9})?)\\?)$`,
);
const BEGIN = "-----BEGIN ";
const utf8 = (s: string) => Buffer.from(s, "utf8");

const isAlnum = (b: number) => (b >= 48 && b <= 57) || (b >= 65 && b <= 90) || (b >= 97 && b <= 122);
function encodeBytes(value: string, keep: string, space?: string): string {
  let out = "";
  for (const b of utf8(value)) {
    if (space !== undefined && b === 32) out += space;
    else if (isAlnum(b) || keep.includes(String.fromCharCode(b))) out += String.fromCharCode(b);
    else out += `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

/** `value` as HTML text or an attribute shows it. */
function htmlEscaped(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

/** `value` as `shellQuote` (`'...'` with `'` -> `'\''`) writes its inner text. */
const shellSingleInner = (s: string) => s.replaceAll("'", "'\\''");
/** `value` as bash `printf %q` writes a single line (escapes `,`; `#` and `~` only at start). */
const bashPrintfQ = (s: string) => s.replace(/([^A-Za-z0-9_@%+=:./#~-])/g, "\\$1").replace(/^([#~])/, "\\$1");
/** `value` as zsh `printf %q` writes a single line (leaves `!` and mid-word `~` bare; escapes `#` mid-word and leading `=`/`~`). */
const zshPrintfQ = (s: string) => s.replace(/([^A-Za-z0-9_@%+=:,./!~-])/g, "\\$1").replace(/^([=~])/, "\\$1");
/** `value` as bash `declare -p` / `export -p` writes it inside `"..."` (escapes `"`, `\`, `$`, `` ` ``). */
const bashDoubleInner = (s: string) => s.replace(/([\\"$`])/g, "\\$1");
/** `value` as bash `printf %q` writes it inside `$'...'` (ANSI-C quoting). */
const ansiCInner = (s: string) =>
  s.replaceAll("\\", "\\\\").replaceAll("'", "\\'").replaceAll("\n", "\\n").replaceAll("\r", "\\r").replaceAll("\t", "\\t");

export class Masker {
  /** Each form and what it becomes, longest first. */
  readonly patterns: [form: string, shown: string][] = [];
  /** The pieces of its values' runs, masked wherever they show. */
  readonly #fragments = new Fragments();

  /**
   * `new Masker` plus the forms a web page or a recording's trace shows a value in: JSON- and HTML-escaped, as a
   * page's script posts it (`+` for a space), and its base64 inside a longer encoded string at any of the three byte
   * alignments (the characters that depend only on the value). For screens' recordings, where a page may echo or
   * encode what was typed into it.
   */
  static thorough(secrets: [name: string, value: string][] = []): Masker {
    const masker = new Masker(secrets);
    for (const [name, value] of secrets) {
      const bytes = utf8(value);
      if (bytes.length < MIN_LEN) continue;
      const shown = `***${name}***`;
      const forms = [JSON.stringify(value).slice(1, -1), htmlEscaped(value), encodeBytes(value, "-_.!~*'()").replaceAll("%20", "+")];
      for (let prefix = 0; prefix < 3; prefix++) {
        const encoded = Buffer.concat([Buffer.alloc(prefix), bytes]).toString("base64");
        // Character i covers bits 6i..6i+6; those wholly inside the value's bits depend on it alone.
        const start = Math.ceil((8 * prefix) / 6);
        const end = Math.floor((8 * (prefix + bytes.length)) / 6);
        if (end >= start + 6) {
          const inner = encoded.slice(start, end);
          forms.push(inner, inner.replace(/\+/g, "-").replace(/\//g, "_"));
        }
      }
      for (const form of forms) {
        if (utf8(form).length >= MIN_LEN && !masker.patterns.some(([p]) => p === form)) masker.patterns.push([form, shown]);
      }
    }
    masker.#sort();
    return masker;
  }

  constructor(secrets: [name: string, value: string][] = []) {
    for (const [name, value] of secrets) {
      const bytes = utf8(value);
      if (bytes.length < MIN_LEN) continue;
      const shown = `***${name}***`;
      const b64 = bytes.toString("base64");
      const url = b64.replace(/\+/g, "-").replace(/\//g, "_");
      const forms = [
        value,
        JSON.stringify(value).slice(1, -1),
        shellSingleInner(value),
        ansiCInner(value),
        bashPrintfQ(value),
        zshPrintfQ(value),
        bashDoubleInner(value),
        b64,
        url,
        url.replace(/=+$/, ""),
        encodeBytes(value, "-_.!~*'()"),
        encodeBytes(value, "*-._", "+"),
        ...value
          .split(/\r?\n|(?:\\r)?\\n/)
          .map((l) => l.trim())
          .filter((l) => !pemArmor(l))
          .flatMap((l) => [l, l.replace(/=+$/, ""), JSON.stringify(l).slice(1, -1), shellSingleInner(l), ansiCInner(l), bashPrintfQ(l), zshPrintfQ(l), bashDoubleInner(l)])
          .filter((l) => utf8(l).length >= MIN_LINE),
      ];
      // Trailing short lines (MIN_LINE..MIN_FRAGMENT-1) of 64- and 76-column wrapped base64 (`base64`, `openssl base64`).
      for (const encoded of b64 === url ? [b64] : [b64, url]) {
        for (const width of [64, 76]) {
          const tail = encoded.slice(Math.floor(encoded.length / width) * width);
          if (tail.length >= MIN_LINE && tail.length < MIN_FRAGMENT) forms.push(tail, tail.replace(/=+$/, ""));
        }
      }
      // Base64 at all three byte alignments (0, 1, 2) so `base64 "$CLAUDE_ENV_FILE"` is masked regardless of offset.
      for (let prefix = 0; prefix < 3; prefix++) {
        const encoded = prefix === 0 ? b64 : Buffer.concat([Buffer.alloc(prefix), bytes]).toString("base64");
        const start = Math.ceil((8 * prefix) / 6);
        const end = Math.floor((8 * (prefix + bytes.length)) / 6);
        if (end >= start + 6) {
          const inner = encoded.slice(start, end);
          const innerUrl = inner.replace(/\+/g, "-").replace(/\//g, "_");
          if (inner.length < MIN_FRAGMENT) {
            forms.push(inner);
            if (innerUrl !== inner) forms.push(innerUrl);
          }
          this.#fragments.add(inner, shown);
          if (innerUrl !== inner) this.#fragments.add(innerUrl, shown);
        }
      }
      for (const form of forms) if (utf8(form).length >= MIN_LEN && !this.patterns.some(([p]) => p === form)) this.patterns.push([form, shown]);
      this.#fragments.add(value, shown);
    }
    this.#sort();
  }

  #sort() {
    this.patterns.sort((a, b) => utf8(b[0]).length - utf8(a[0]).length);
  }

  /** This masker with `other`'s forms too. */
  and(other: Masker): Masker {
    for (const [p, s] of other.patterns) if (!this.patterns.some(([q]) => q === p)) this.patterns.push([p, s]);
    this.#fragments.and(other.#fragments);
    this.#sort();
    return this;
  }

  get empty(): boolean {
    return this.patterns.length === 0 && this.#fragments.size === 0;
  }

  /** Whether `text` shows one of its values in a form it masks, a piece of one, or a private key. */
  finds(text: string): boolean {
    return text.includes("PRIVATE KEY-----") || this.patterns.some(([p]) => text.includes(p)) || this.#fragments.spans(text).length > 0;
  }

  /** Where `text` shows its forms and pieces, all found in the text as it is, those that overlap made one (the one that
   * starts first, and of two there the longer, names it): a run of a key's lines, some whole and some cut, is one mark
   * with no short leftover between them. */
  #spans(text: string): [start: number, end: number, shown: string][] {
    const all = this.#fragments.spans(text);
    for (const [p, shown] of this.patterns) for (let at = text.indexOf(p); at >= 0; at = text.indexOf(p, at + 1)) all.push([at, at + p.length, shown]);
    all.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
    const out: [number, number, string][] = [];
    for (const span of all) {
      const last = out.at(-1);
      if (last && span[0] < last[1]) last[1] = Math.max(last[1], span[1]);
      else out.push(span);
    }
    return out;
  }

  text(text: string): string {
    let out = "";
    let from = 0;
    for (const [start, end, shown] of this.#spans(text)) {
      out += text.slice(from, start) + shown;
      from = end;
    }
    out += text.slice(from);
    return out.includes("PRIVATE KEY-----") ? out.replace(PRIVATE_KEY, HIDDEN) : out;
  }

  /** Masks any secret spans in a binary/protobuf buffer in-place with `*` bytes of equal length so wire framing stays valid. */
  maskBytesInPlace(buf: Uint8Array): boolean {
    const latin = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength).toString("latin1");
    if (!this.finds(latin)) return false;
    let changed = false;
    for (const [start, end] of this.#spans(latin)) {
      buf.fill(0x2a, start, end);
      changed = true;
    }
    if (latin.includes("PRIVATE KEY-----")) {
      for (const m of latin.matchAll(PRIVATE_KEY)) {
        buf.fill(0x2a, m.index, m.index + m[0].length);
        changed = true;
      }
    }
    return changed;
  }

  /** Every string in a JSON value, object keys included. */
  value<T>(value: T): T {
    if (typeof value === "string") return this.text(value) as T;
    if (Array.isArray(value)) return value.map((v) => this.value(v)) as T;
    if (value && typeof value === "object")
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [this.text(k), this.value(v)])) as T;
    return value;
  }

  /** Like `value`, and also recursively parses and masks strings that hold nested JSON objects/arrays (e.g. fx tool outputs),
   * returning the original value untouched (by reference) when nothing inside it was masked. */
  jsonValue<T>(value: T): T {
    if (typeof value === "string") {
      const trimmed = value.trim();
      if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
        try {
          const parsed = JSON.parse(value);
          const masked = this.jsonValue(parsed);
          if (masked === parsed) return value;
          return JSON.stringify(masked) as T;
        } catch {}
      }
      const next = this.text(value);
      return (next === value ? value : next) as T;
    }
    if (Array.isArray(value)) {
      let changed = false;
      const out = value.map((v) => {
        const m = this.jsonValue(v);
        if (m !== v) changed = true;
        return m;
      });
      return (changed ? out : value) as T;
    }
    if (value && typeof value === "object") {
      let changed = false;
      const entries = Object.entries(value).map(([k, v]) => {
        const mk = this.text(k);
        const mv = this.jsonValue(v);
        if (mk !== k || mv !== v) changed = true;
        return [mk, mv] as const;
      });
      return (changed ? Object.fromEntries(entries) : value) as T;
    }
    return value;
  }

  /** How many characters at the end of `text` could start a form not yet complete: live text holds them back. */
  held(text: string): number {
    // A private key's block not yet closed, or what could still become its header.
    const open = text.lastIndexOf(BEGIN);
    if (open >= 0 && OPENING.test(text.slice(open))) return text.length - open;
    let cut = text.length;
    for (let at = Math.max(0, text.length - (BEGIN.length - 1)); at < cut; at++) if (BEGIN.startsWith(text.slice(at))) cut = at;
    const longest = this.patterns[0]?.[0].length ?? 0;
    for (let at = Math.max(0, text.length - (longest - 1)); at < cut; at++) {
      const tail = text.slice(at);
      if (this.patterns.some(([p]) => p.length > tail.length && p.startsWith(tail))) cut = at;
    }
    // A run at the end that could still grow into a piece of a value.
    cut = Math.min(cut, this.#fragments.opening(text));
    // Never inside a form, a piece of a value or a key's block whole in the text: the cut goes back to its start, so
    // neither half goes out unmasked (a value's end can be another form's start, and a piece can grow). Nor right after
    // one whose run goes on past the cut: a piece starting there would be one mark with it in the whole text.
    const spans: [number, number][] = [...text.matchAll(PRIVATE_KEY)].map((m) => [m.index, m.index + m[0].length]);
    for (const [start, end] of this.#spans(text)) spans.push([start, end]);
    const runGoesOn = (at: number) => at > 0 && at < text.length && RUN_CHAR.test(text.slice(at - 1, at + 1));
    for (let moved = true; moved; ) {
      moved = false;
      for (const [start, end] of spans)
        if (start < cut && (cut < end || (cut === end && runGoesOn(cut)))) {
          cut = start;
          moved = true;
        }
    }
    return text.length - cut;
  }
}

/**
 * What a screen's recording scrubs: its agent session's secrets,
 * and each value filled into it, in every form a page or a trace may show them (`Masker.thorough`). A value too short
 * to mask wherever it appears (a card's 3-digit code, under MIN_LEN) is masked where it is a field's value: a whole
 * JSON string, and an HTML `value` attribute.
 */
export class Scrub {
  private readonly masker: Masker;
  private readonly short: [shown: string, value: string][];

  constructor(secrets: [name: string, value: string][] = []) {
    this.masker = Masker.thorough(secrets);
    this.short = secrets.filter(([, v]) => v !== "" && utf8(v).length < MIN_LEN).map(([name, v]) => [`***${name}***`, v]);
  }

  text(text: string): string {
    let out = this.masker.text(text);
    for (const [shown, value] of this.short) {
      if (out === value) return shown;
      for (const [open, close] of [['"', '"'], ["'", "'"], ["&quot;", "&quot;"], ['\\"', '\\"']]) {
        out = out.replaceAll(`value=${open}${value}${close}`, `value=${open}${shown}${close}`);
      }
    }
    return out;
  }

  /** Every string in a JSON value, object keys included (the short values only where they are a whole value). */
  value<T>(value: T): T {
    const masked = this.masker.value(value);
    if (this.short.length === 0) return masked;
    const shortOnly = (v: unknown): unknown => {
      if (typeof v === "string") return this.text(v);
      if (Array.isArray(v)) return v.map(shortOnly);
      if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shortOnly(x)]));
      return v;
    };
    return shortOnly(masked) as T;
  }
}
