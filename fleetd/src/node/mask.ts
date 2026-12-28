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
const IS_RUN = new Uint8Array(128);
for (const ch of "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/_-") {
  IS_RUN[ch.charCodeAt(0)] = 1;
}
const isRunChar = (code: number) => code < 128 && IS_RUN[code] === 1;
const HASH_BASE = 131;
/** HASH_BASE ** (MIN_FRAGMENT - 1), mod 2^32: what the character leaving the window weighed. */
const HASH_TOP = Array.from({ length: MIN_FRAGMENT - 1 }).reduce<number>((p) => Math.imul(p, HASH_BASE), 1);
/** The hash of `s`'s MIN_FRAGMENT characters starting at `from`. */
function hashAt(s: string, from: number): number {
  let h = 0;
  for (let i = 0; i < MIN_FRAGMENT; i++) h = (Math.imul(h, HASH_BASE) + s.charCodeAt(from + i)) | 0;
  return h;
}
function matchesWindow(a: string, aOff: number, b: string, bOff: number): boolean {
  for (let i = 0; i < MIN_FRAGMENT; i++) {
    if (a.charCodeAt(aOff + i) !== b.charCodeAt(bOff + i)) return false;
  }
  return true;
}
const EMPTY_I32 = new Int32Array(0);

/**
 * Every MIN_FRAGMENT-character window of the secrets' runs, by a rolling hash in a flat open-addressed table:
 * runs are indexed in place without slicing per-window substrings, and text is scanned once in time linear in its
 * length however many secrets there are.
 */
class Fragments {
  #cap = 0;
  #count = 0;
  #hashes = EMPTY_I32;
  #runIdxs = EMPTY_I32;
  #offsets = EMPTY_I32;
  readonly #seenRuns = new Set<string>();
  readonly #runShown: string[] = [];
  /** The runs themselves, for live text: what may still grow into a fragment. */
  readonly runs: string[] = [];

  get size(): number {
    return this.runs.length;
  }

  #ensure(adding: number): void {
    const needed = this.#count + adding;
    if (this.#cap > 0 && needed * 5 <= this.#cap * 3) return;
    let nextCap = Math.max(16, this.#cap * 2);
    while (needed * 5 > nextCap * 3) nextCap *= 2;
    const hashes = new Int32Array(nextCap);
    const runIdxs = new Int32Array(nextCap);
    runIdxs.fill(-1);
    const offsets = new Int32Array(nextCap);
    const mask = nextCap - 1;
    const oldHashes = this.#hashes;
    const oldRunIdxs = this.#runIdxs;
    const oldOffsets = this.#offsets;
    for (let i = 0; i < this.#cap; i++) {
      const rIdx = oldRunIdxs[i]!;
      if (rIdx === -1) continue;
      const h = oldHashes[i]!;
      let slot = h & mask;
      while (runIdxs[slot] !== -1) slot = (slot + 1) & mask;
      hashes[slot] = h;
      runIdxs[slot] = rIdx;
      offsets[slot] = oldOffsets[i]!;
    }
    this.#cap = nextCap;
    this.#hashes = hashes;
    this.#runIdxs = runIdxs;
    this.#offsets = offsets;
  }

  #insert(h: number, runIdx: number, at: number, run: string): void {
    const mask = this.#cap - 1;
    const hashes = this.#hashes;
    const runIdxs = this.#runIdxs;
    const offsets = this.#offsets;
    const runs = this.runs;
    let slot = h & mask;
    while (runIdxs[slot] !== -1) {
      if (hashes[slot] === h && matchesWindow(runs[runIdxs[slot]!]!, offsets[slot]!, run, at)) return;
      slot = (slot + 1) & mask;
    }
    hashes[slot] = h;
    runIdxs[slot] = runIdx;
    offsets[slot] = at;
    this.#count++;
  }

  /** Indexes a single pure-run string (every character satisfies `isRunChar`). */
  addRun(run: string, shown: string): void {
    if (run.length < MIN_FRAGMENT || this.#seenRuns.has(run)) return;
    const runIdx = this.runs.length;
    this.runs.push(run);
    this.#runShown.push(shown);
    this.#seenRuns.add(run);
    const last = run.length - MIN_FRAGMENT;
    this.#ensure(last + 1);
    let h = hashAt(run, 0);
    for (let at = 0; ; at++) {
      this.#insert(h, runIdx, at, run);
      if (at === last) break;
      h = (Math.imul(h - Math.imul(run.charCodeAt(at), HASH_TOP), HASH_BASE) + run.charCodeAt(at + MIN_FRAGMENT)) | 0;
    }
  }

  /** Indexes a standard base64 run and, when it contains `+` or `/`, its URL-safe counterpart (inserting only the
   * windows that differ from the standard form). */
  addBase64(inner: string, shown: string): void {
    this.addRun(inner, shown);
    if (!inner.includes("+") && !inner.includes("/")) return;
    const url = inner.replace(/\+/g, "-").replace(/\//g, "_");
    if (url.length < MIN_FRAGMENT || this.#seenRuns.has(url)) return;
    const runIdx = this.runs.length;
    this.runs.push(url);
    this.#runShown.push(shown);
    this.#seenRuns.add(url);
    const last = url.length - MIN_FRAGMENT;
    // Count windows containing `-` (45) or `_` (95), which are the only windows differing from `inner`.
    let lastDiff = -1;
    for (let i = 0; i < MIN_FRAGMENT - 1; i++) {
      const c = url.charCodeAt(i);
      if (c === 45 || c === 95) lastDiff = i;
    }
    this.#ensure(last + 1);
    let h = hashAt(url, 0);
    for (let at = 0; ; at++) {
      const enter = url.charCodeAt(at + MIN_FRAGMENT - 1);
      if (enter === 45 || enter === 95) lastDiff = at + MIN_FRAGMENT - 1;
      if (lastDiff >= at) this.#insert(h, runIdx, at, url);
      if (at === last) break;
      h = (Math.imul(h - Math.imul(url.charCodeAt(at), HASH_TOP), HASH_BASE) + url.charCodeAt(at + MIN_FRAGMENT)) | 0;
    }
  }

  add(value: string, shown: string): void {
    const n = value.length;
    if (n < MIN_FRAGMENT) return;
    let i = 0;
    while (i < n) {
      while (i < n && !isRunChar(value.charCodeAt(i))) i++;
      const start = i;
      while (i < n && isRunChar(value.charCodeAt(i))) i++;
      if (i - start >= MIN_FRAGMENT) this.addRun(start === 0 && i === n ? value : value.slice(start, i), shown);
    }
  }

  and(other: Fragments): void {
    for (let i = 0; i < other.runs.length; i++) this.addRun(other.runs[i]!, other.#runShown[i]!);
  }

  /** Whether `text` shows any piece of a secret. */
  hasSpan(text: string): boolean {
    if (this.#count === 0 || text.length < MIN_FRAGMENT) return false;
    const hashes = this.#hashes;
    const runIdxs = this.#runIdxs;
    const offsets = this.#offsets;
    const runs = this.runs;
    const mask = this.#cap - 1;
    const n = text.length;
    let i = 0;
    while (i < n) {
      while (i < n && !isRunChar(text.charCodeAt(i))) i++;
      const start = i;
      while (i < n && isRunChar(text.charCodeAt(i))) i++;
      if (i - start < MIN_FRAGMENT) continue;
      let h = hashAt(text, start);
      const lastStart = i - MIN_FRAGMENT;
      for (let pos = start; ; pos++) {
        let slot = h & mask;
        while (runIdxs[slot] !== -1) {
          if (hashes[slot] === h && matchesWindow(runs[runIdxs[slot]!]!, offsets[slot]!, text, pos)) return true;
          slot = (slot + 1) & mask;
        }
        if (pos === lastStart) break;
        h = (Math.imul(h - Math.imul(text.charCodeAt(pos), HASH_TOP), HASH_BASE) + text.charCodeAt(pos + MIN_FRAGMENT)) | 0;
      }
    }
    return false;
  }

  /** Where `text` shows a piece of a secret: each span, and what it becomes; overlapping and touching windows of one
   * run are one span. */
  spans(text: string): [start: number, end: number, shown: string][] {
    const out: [number, number, string][] = [];
    if (this.#count === 0 || text.length < MIN_FRAGMENT) return out;
    const hashes = this.#hashes;
    const runIdxs = this.#runIdxs;
    const offsets = this.#offsets;
    const runs = this.runs;
    const runShown = this.#runShown;
    const mask = this.#cap - 1;
    const n = text.length;
    let i = 0;
    while (i < n) {
      while (i < n && !isRunChar(text.charCodeAt(i))) i++;
      const start = i;
      while (i < n && isRunChar(text.charCodeAt(i))) i++;
      if (i - start < MIN_FRAGMENT) continue;
      let h = hashAt(text, start);
      const lastStart = i - MIN_FRAGMENT;
      for (let pos = start; ; pos++) {
        let slot = h & mask;
        while (runIdxs[slot] !== -1) {
          if (hashes[slot] === h) {
            const rIdx = runIdxs[slot]!;
            if (matchesWindow(runs[rIdx]!, offsets[slot]!, text, pos)) {
              const last = out.at(-1);
              if (last && last[1] >= pos) last[1] = pos + MIN_FRAGMENT;
              else out.push([pos, pos + MIN_FRAGMENT, runShown[rIdx]!]);
              break;
            }
          }
          slot = (slot + 1) & mask;
        }
        if (pos === lastStart) break;
        h = (Math.imul(h - Math.imul(text.charCodeAt(pos), HASH_TOP), HASH_BASE) + text.charCodeAt(pos + MIN_FRAGMENT)) | 0;
      }
    }
    return out;
  }

  /** Where the end of `text` could still become a fragment as more text comes: the first of its last MIN_FRAGMENT - 1
   * characters that start a piece of a run. */
  opening(text: string): number {
    const n = text.length;
    if (this.runs.length === 0 || n === 0) return n;
    const minAt = Math.max(0, n - (MIN_FRAGMENT - 1));
    let tailStart = n;
    while (tailStart > minAt && isRunChar(text.charCodeAt(tailStart - 1))) tailStart--;
    if (tailStart === n) return n;
    // Grow suffix length from 1 up to n - tailStart; if no run contains a suffix of length L, none can contain L + 1.
    let candidates = this.runs;
    let matchedLen = 0;
    const maxLen = n - tailStart;
    for (let len = 1; len <= maxLen; len++) {
      const tail = text.slice(n - len);
      let next: string[] | undefined;
      for (let j = 0; j < candidates.length; j++) {
        const r = candidates[j]!;
        if (r.includes(tail)) {
          if (!next) next = [r];
          else next.push(r);
        }
      }
      if (!next) break;
      matchedLen = len;
      candidates = next;
    }
    return n - matchedLen;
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
/** UTF-8 byte length is always >= UTF-16 code unit length, so avoid Buffer.byteLength when `s.length >= min`. */
const hasMinBytes = (s: string, min: number) => s.length >= min || Buffer.byteLength(s, "utf8") >= min;

const isAlnum = (b: number) => (b >= 48 && b <= 57) || (b >= 65 && b <= 90) || (b >= 97 && b <= 122);
function makeEncodeTable(keep: string, space?: string): { table: string[]; kept: Uint8Array } {
  const table = new Array<string>(256);
  const kept = new Uint8Array(256);
  for (let b = 0; b < 256; b++) {
    if (space !== undefined && b === 32) {
      table[b] = space;
    } else if (isAlnum(b) || keep.includes(String.fromCharCode(b))) {
      table[b] = String.fromCharCode(b);
      kept[b] = 1;
    } else {
      table[b] = `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
    }
  }
  return { table, kept };
}
const PERCENT_ENC = makeEncodeTable("-_.!~*'()");
const FORM_ENC = makeEncodeTable("*-._", "+");
const QUERY_ENC = makeEncodeTable("-_.!~*'()", "+");

function encodeBytes(bytes: Uint8Array, value: string, enc: { table: string[]; kept: Uint8Array }): string {
  const { table, kept } = enc;
  let i = 0;
  const n = bytes.length;
  while (i < n && kept[bytes[i]!] === 1) i++;
  if (i === n) return value;
  let out = i > 0 ? value.slice(0, i) : "";
  for (; i < n; i++) out += table[bytes[i]!]!;
  return out;
}

/** `value` as HTML text or an attribute shows it. */
const HTML_SPECIAL = /[&<>"']/;
function htmlEscaped(value: string): string {
  return HTML_SPECIAL.test(value)
    ? value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!)
    : value;
}

/** `value` as `shellQuote` (`'...'` with `'` -> `'\''`) writes its inner text. */
const shellSingleInner = (s: string) => (s.includes("'") ? s.replaceAll("'", "'\\''") : s);
/** `value` as bash `printf %q` writes a single line (escapes `,`; `#` and `~` only at start). */
const bashPrintfQ = (s: string) => s.replace(/([^A-Za-z0-9_@%+=:./#~-])/g, "\\$1").replace(/^([#~])/, "\\$1");
/** `value` as zsh `printf %q` writes a single line (leaves `!` and mid-word `~` bare; escapes `#` mid-word and leading `=`/`~`). */
const zshPrintfQ = (s: string) => s.replace(/([^A-Za-z0-9_@%+=:,./!~-])/g, "\\$1").replace(/^([=~])/, "\\$1");
/** `value` as bash `declare -p` / `export -p` writes it inside `"..."` (escapes `"`, `\`, `$`, `` ` ``). */
const bashDoubleInner = (s: string) => s.replace(/([\\"$`])/g, "\\$1");
/** `value` as bash `printf %q` writes it inside `$'...'` (ANSI-C quoting). */
const ansiCInner = (s: string) =>
  s.replaceAll("\\", "\\\\").replaceAll("'", "\\'").replaceAll("\n", "\\n").replaceAll("\r", "\\r").replaceAll("\t", "\\t");
/** Any string matching this is unchanged by JSON, shellSingle, ansiC, bashPrintfQ, zshPrintfQ and bashDouble escaping. */
const NO_ESCAPE = /^[A-Za-z0-9_@%+:./-][A-Za-z0-9_@%+=:./-]*$/;
const LINE_SPLIT = /\r?\n|(?:\\r)?\\n/;
const REGEX_SPECIAL = /[.*+?^${}()|[\]\\]/g;
const QUICK_RE_THRESHOLD = 3;
const QUICK_RE_PREFIX_LEN = 64;
const QUICK_RE_MAX_SOURCE = 65536;

/** A picture (PNG, JPEG, GIF, WebP), a PDF or a sound (WAV, MP3) as JSON carries it: base64 from its first bytes on,
 * alone or in a `data:` address. The shortest whole picture is a GIF of 36 characters. An MP3 may start with only two
 * fixed characters, as a path can, so it takes more of them. */
const MEDIA =
  /^(?:data:[\w.+-]+\/[\w.+-]+;base64,)?((?:(?:iVBORw0KGgo|\/9j\/|R0lGOD|UklGR|JVBERi0|SUQz)[A-Za-z0-9+/]{24,}|\/\/[I-Po-v][A-Za-z0-9+/]{256,})={0,2})$/;
/** A run this long doesn't turn up in base64 by chance: once in some 300 million pictures of 1 MB. */
const NO_CHANCE = 8;

/** Where a program keeps pictures in the JSON of one column's cells: the keys down to each, "*" for all in a list. Its
 * base64 is there alone when the last key is `data`, and else in a `data:` address. */
export type PicturePlaces = readonly (readonly string[])[];

export class Masker {
  /** Each form and what it becomes, longest first. */
  readonly patterns: [form: string, shown: string][] = [];
  readonly #seen = new Set<string>();
  /** The pieces of its values' runs, masked wherever they show. */
  readonly #fragments = new Fragments();
  /** Lazily built multi-pattern quick-filter (`undefined` = not yet built, `null` = disabled/fallback). */
  #quickRe: RegExp | null | undefined = undefined;
  #patternCalls = 0;
  /** Lazily built 1- and 2-char prefix indexes for `held()`. */
  #heldPrefix1: Set<number> | undefined = undefined;
  #heldPrefix2: Map<number, string[]> | undefined = undefined;

  /**
   * `new Masker` plus the forms a web page or a recording's trace shows a value in: JSON- and HTML-escaped, as a
   * page's script posts it (`+` for a space), and its base64 inside a longer encoded string at any of the three byte
   * alignments (the characters that depend only on the value). For screens' recordings, where a page may echo or
   * encode what was typed into it.
   */
  static thorough(secrets: [name: string, value: string][] = []): Masker {
    const masker = new Masker();
    if (secrets.length > 0) masker.#addSecrets(secrets, true);
    return masker;
  }

  constructor(secrets: [name: string, value: string][] = []) {
    if (secrets.length > 0) this.#addSecrets(secrets, false);
  }

  #addPattern(form: string, shown: string, minBytes: number): void {
    if (!this.#seen.has(form) && hasMinBytes(form, minBytes)) {
      this.#seen.add(form);
      this.patterns.push([form, shown]);
    }
  }

  #addEscaped(s: string, shown: string, minBytes: number): void {
    this.#addPattern(s, shown, minBytes);
    if (NO_ESCAPE.test(s)) return;
    this.#addPattern(JSON.stringify(s).slice(1, -1), shown, minBytes);
    this.#addPattern(shellSingleInner(s), shown, minBytes);
    this.#addPattern(ansiCInner(s), shown, minBytes);
    this.#addPattern(bashPrintfQ(s), shown, minBytes);
    this.#addPattern(zshPrintfQ(s), shown, minBytes);
    this.#addPattern(bashDoubleInner(s), shown, minBytes);
  }

  #addSecrets(secrets: [name: string, value: string][], thorough: boolean): void {
    for (const [name, value] of secrets) {
      const bytes = utf8(value);
      if (bytes.length < MIN_LEN) continue;
      const shown = `***${name}***`;
      const b64 = bytes.toString("base64");
      const hasUrlDiff = b64.includes("+") || b64.includes("/");
      const url = hasUrlDiff ? b64.replace(/\+/g, "-").replace(/\//g, "_") : b64;

      this.#addEscaped(value, shown, MIN_LEN);
      this.#addPattern(b64, shown, MIN_LEN);
      if (hasUrlDiff) this.#addPattern(url, shown, MIN_LEN);
      if (url.endsWith("=")) this.#addPattern(url.replace(/=+$/, ""), shown, MIN_LEN);
      this.#addPattern(encodeBytes(bytes, value, PERCENT_ENC), shown, MIN_LEN);
      this.#addPattern(encodeBytes(bytes, value, FORM_ENC), shown, MIN_LEN);
      if (thorough) {
        this.#addPattern(htmlEscaped(value), shown, MIN_LEN);
        if (bytes.includes(32)) this.#addPattern(encodeBytes(bytes, value, QUERY_ENC), shown, MIN_LEN);
      }

      if (value.includes("\n") || value.includes("\\n")) {
        for (const raw of value.split(LINE_SPLIT)) {
          const l = raw.trim();
          if (!l || pemArmor(l)) continue;
          this.#addEscaped(l, shown, MIN_LINE);
          if (l.endsWith("=")) this.#addPattern(l.replace(/=+$/, ""), shown, MIN_LINE);
        }
      } else {
        const l = value.trim();
        if (l && !pemArmor(l)) {
          if (l !== value) this.#addEscaped(l, shown, MIN_LINE);
          if (l.endsWith("=")) this.#addPattern(l.replace(/=+$/, ""), shown, MIN_LINE);
        }
      }

      // Trailing short lines (MIN_LINE..MIN_FRAGMENT-1) of 64- and 76-column wrapped base64 (`base64`, `openssl base64`).
      for (const encoded of hasUrlDiff ? [b64, url] : [b64]) {
        for (const width of [64, 76]) {
          const tail = encoded.slice(Math.floor(encoded.length / width) * width);
          if (tail.length >= MIN_LINE && tail.length < MIN_FRAGMENT) {
            this.#addPattern(tail, shown, MIN_LEN);
            if (tail.endsWith("=")) this.#addPattern(tail.replace(/=+$/, ""), shown, MIN_LEN);
          }
        }
      }

      // Base64 at all three byte alignments (0, 1, 2) so `base64 "$CLAUDE_ENV_FILE"` is masked regardless of offset.
      let padded: Buffer | undefined;
      for (let prefix = 0; prefix < 3; prefix++) {
        const start = Math.ceil((8 * prefix) / 6);
        const end = Math.floor((8 * (prefix + bytes.length)) / 6);
        if (end < start + 6) continue;
        let encoded: string;
        if (prefix === 0) {
          encoded = b64;
        } else {
          if (!padded) {
            padded = Buffer.allocUnsafe(bytes.length + 2);
            padded[0] = 0;
            padded[1] = 0;
            bytes.copy(padded, 2);
          }
          encoded = padded.subarray(2 - prefix).toString("base64");
        }
        const inner = encoded.slice(start, end);
        if (inner.length < MIN_FRAGMENT) {
          this.#addPattern(inner, shown, MIN_LEN);
          if (inner.includes("+") || inner.includes("/")) {
            this.#addPattern(inner.replace(/\+/g, "-").replace(/\//g, "_"), shown, MIN_LEN);
          }
        } else {
          this.#fragments.addBase64(inner, shown);
        }
      }

      this.#fragments.add(value, shown);
    }
    this.#sort();
  }

  #sort() {
    this.patterns.sort((a, b) => b[0].length - a[0].length);
  }

  #invalidateCaches() {
    this.#quickRe = undefined;
    this.#patternCalls = 0;
    this.#heldPrefix1 = undefined;
    this.#heldPrefix2 = undefined;
  }

  #getQuickRe(): RegExp | null {
    if (this.#quickRe !== undefined) return this.#quickRe;
    if (this.patterns.length < 4 || ++this.#patternCalls < QUICK_RE_THRESHOLD) return null;
    const seen = new Set<string>();
    const parts: string[] = [];
    let totalLen = 0;
    for (let i = 0; i < this.patterns.length; i++) {
      const p = this.patterns[i]![0];
      let cut = p.length <= QUICK_RE_PREFIX_LEN ? p.length : QUICK_RE_PREFIX_LEN;
      if (cut < p.length) {
        const lastCode = p.charCodeAt(cut - 1);
        if (lastCode >= 0xd800 && lastCode <= 0xdbff) cut--;
      }
      const prefix = cut === p.length ? p : p.slice(0, cut);
      if (seen.has(prefix)) continue;
      seen.add(prefix);
      const escaped = prefix.replace(REGEX_SPECIAL, "\\$&");
      totalLen += escaped.length + 1;
      if (totalLen > QUICK_RE_MAX_SOURCE) {
        this.#quickRe = null;
        return null;
      }
      parts.push(escaped);
    }
    try {
      this.#quickRe = parts.length > 0 ? new RegExp(parts.join("|")) : null;
    } catch {
      this.#quickRe = null;
    }
    return this.#quickRe;
  }

  #ensureHeldIndex(): void {
    if (this.#heldPrefix2 !== undefined) return;
    const p1 = new Set<number>();
    const p2 = new Map<number, string[]>();
    for (let i = 0; i < this.patterns.length; i++) {
      const p = this.patterns[i]![0];
      const c0 = p.charCodeAt(0);
      p1.add(c0);
      if (p.length > 2) {
        const key = (c0 << 16) | p.charCodeAt(1);
        const bucket = p2.get(key);
        if (bucket) bucket.push(p);
        else p2.set(key, [p]);
      }
    }
    this.#heldPrefix1 = p1;
    this.#heldPrefix2 = p2;
  }

  /** This masker with `other`'s forms too. */
  and(other: Masker): Masker {
    for (const [p, s] of other.patterns) {
      if (!this.#seen.has(p)) {
        this.#seen.add(p);
        this.patterns.push([p, s]);
      }
    }
    this.#fragments.and(other.#fragments);
    this.#sort();
    this.#invalidateCaches();
    return this;
  }

  get empty(): boolean {
    return this.patterns.length === 0 && this.#fragments.size === 0;
  }

  /** Whether `text` shows one of its values in a form it masks, a piece of one, or a private key. */
  finds(text: string): boolean {
    if (text.includes("PRIVATE KEY-----")) return true;
    if (this.patterns.length > 0) {
      const quick = this.#getQuickRe();
      if (!quick || quick.test(text)) {
        for (let i = 0; i < this.patterns.length; i++) if (text.includes(this.patterns[i]![0])) return true;
      }
    }
    return this.#fragments.hasSpan(text);
  }

  /** Where `text` shows its forms and pieces, all found in the text as it is, those that overlap made one (the one that
   * starts first, and of two there the longer, names it): a run of a key's lines, some whole and some cut, is one mark
   * with no short leftover between them. */
  #spans(text: string, fragments = true): [start: number, end: number, shown: string][] {
    const all = fragments ? this.#fragments.spans(text) : [];
    if (this.patterns.length > 0) {
      const quick = this.#getQuickRe();
      if (!quick || quick.test(text)) {
        for (let i = 0; i < this.patterns.length; i++) {
          const [p, shown] = this.patterns[i]!;
          for (let at = text.indexOf(p); at >= 0; at = text.indexOf(p, at + 1)) all.push([at, at + p.length, shown]);
        }
      }
    }
    if (all.length <= 1) return all;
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
    return this.#marked(text, this.#spans(text));
  }

  /** One cell of a session's database: as `text` masks it, but for the pictures the program keeps at `pictures`. */
  cell(text: string, pictures: PicturePlaces = []): string {
    return this.#marked(text, this.#cellSpans(text, pictures));
  }

  #marked(text: string, spans: [start: number, end: number, shown: string][]): string {
    if (spans.length === 0) {
      return text.includes("PRIVATE KEY-----") ? text.replace(PRIVATE_KEY, HIDDEN) : text;
    }
    let out = "";
    let from = 0;
    for (const [start, end, shown] of spans) {
      out += text.slice(from, start) + shown;
      from = end;
    }
    out += text.slice(from);
    return out.includes("PRIVATE KEY-----") ? out.replace(PRIVATE_KEY, HIDDEN) : out;
  }

  /** Masks any secret spans in a binary/protobuf buffer in-place with `*` bytes of equal length so wire framing stays valid;
   * in one that is JSON, not the pictures at `pictures`. */
  maskBytesInPlace(buf: Uint8Array, pictures: PicturePlaces = []): boolean {
    const latin = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength).toString("latin1");
    if (!this.finds(latin)) return false;
    let changed = false;
    for (const [start, end] of this.#cellSpans(latin, pictures)) {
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

  /** `text`, but a picture's base64 stays as it is when all it holds is a few characters that match by chance, and the
   * picture's own bytes show no secret. A mark there breaks the picture, and a provider refuses the whole request. A
   * saved value that is itself a picture or PDF, or a piece of one, is masked. */
  #string(text: string): string {
    const next = this.text(text);
    if (next === text) return text;
    return this.#byChance(text) ? text : next;
  }

  /** Whether `text` is a picture's base64 whose every match is there by chance (`#string`). */
  #byChance(text: string): boolean {
    const media = MEDIA.exec(text)?.[1];
    if (!media || this.#spans(text).some(([start, end]) => end - start >= NO_CHANCE)) return false;
    return !this.finds(Buffer.from(media, "base64").toString("utf8"));
  }

  /** `#spans` without those that the base64 of a picture at `pictures` holds by chance. */
  #cellSpans(text: string, pictures: PicturePlaces): [start: number, end: number, shown: string][] {
    const spans = this.#spans(text);
    if (spans.length === 0 || pictures.length === 0) return spans;
    let blanked: string;
    try {
      const cell = JSON.parse(text);
      // Written back it must be the same text, or a place in the one is not that place in the other.
      if (JSON.stringify(cell) !== text) return spans;
      for (const place of pictures) this.#blank(cell, place);
      blanked = JSON.stringify(cell);
    } catch {
      return spans;
    }
    // What stands in a picture alone differs in every character.
    return spans.filter(([start, end]) => text.slice(start, end).split("").some((c, i) => c === blanked[start + i]));
  }

  /** Puts as many spaces for the base64 of each picture at `place` in `value` whose every match is there by chance. */
  #blank(value: any, [key, ...rest]: readonly string[]): void {
    if (key === "*") {
      if (Array.isArray(value)) for (const inner of value) this.#blank(inner, rest);
      return;
    }
    const at = value?.[key!];
    if (rest.length > 0) return this.#blank(at, rest);
    if (typeof at !== "string") return;
    const base64 = at.indexOf(",") + 1;
    if ((base64 > 0 || key === "data") && this.#byChance(at)) value[key!] = at.slice(0, base64) + " ".repeat(at.length - base64);
  }

  /** Every string in a JSON value, object keys included. */
  value<T>(value: T): T {
    if (typeof value === "string") return this.#string(value) as T;
    if (Array.isArray(value)) return value.map((v) => this.value(v)) as T;
    if (value && typeof value === "object")
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [this.text(k), this.value(v)])) as T;
    return value;
  }

  /** A saved value can cover a whole object or a bare number in a tool's JSON text.
   * Leave matches inside string literals to jsonValue, which decodes escapes and protects pictures. */
  #jsonText(text: string): string {
    // Match complete values here. An unrelated large integer can share digits with a key.
    const spans = this.#spans(text, false);
    if (!spans.length) return text;
    const strings = text.matchAll(/"[^"\\]*(?:\\.[^"\\]*)*"/g);
    let field = strings.next().value;
    const outside = spans.filter(([start, end]) => {
      while (field && field.index + field[0].length <= start) field = strings.next().value;
      return !field || start <= field.index || end >= field.index + field[0].length;
    });
    if (!outside.length) return text;
    return this.#marked(text, outside.map(([start, end, shown]) => [start, end, JSON.stringify(shown)]));
  }

  /** Like `value`, and also recursively parses and masks strings that hold nested JSON objects/arrays (e.g. Codex tool outputs),
   * returning the original value untouched (by reference) when nothing inside it was masked. */
  jsonValue<T>(value: T): T {
    if (typeof value === "string") {
      const trimmed = value.trim();
      if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
        const text = this.#jsonText(value);
        try {
          const parsed = JSON.parse(text);
          if (typeof parsed === "string") return parsed as T;
          const masked = this.jsonValue(parsed);
          if (masked === parsed) return text as T;
          return JSON.stringify(masked) as T;
        } catch {
          // A match across part of a token can break the JSON. Falling back to raw
          // text then risks exposing another value hidden behind a JSON escape.
          if (text !== value) return HIDDEN as T;
        }
      }
      return this.#string(value) as T;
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
    const n = text.length;
    if (n === 0) return 0;
    // A private key's block not yet closed, or what could still become its header.
    const open = text.lastIndexOf(BEGIN);
    if (open >= 0 && OPENING.test(text.slice(open))) return n - open;
    let cut = n;
    for (let at = Math.max(0, n - (BEGIN.length - 1)); at < cut; at++) {
      if (text.charCodeAt(at) === 45 && BEGIN.startsWith(text.slice(at))) cut = at;
    }
    if (this.patterns.length > 0) {
      const longest = this.patterns[0]![0].length;
      const start = Math.max(0, n - (longest - 1));
      this.#ensureHeldIndex();
      const prefix2 = this.#heldPrefix2!;
      const limit = Math.min(cut, n - 1);
      for (let at = start; at < limit; at++) {
        const bucket = prefix2.get((text.charCodeAt(at) << 16) | text.charCodeAt(at + 1));
        if (!bucket) continue;
        const tailLen = n - at;
        const tail = text.slice(at);
        for (let j = 0; j < bucket.length; j++) {
          const p = bucket[j]!;
          if (p.length > tailLen && p.startsWith(tail)) {
            cut = at;
            break;
          }
        }
        if (cut === at) break;
      }
      if (cut === n && this.#heldPrefix1!.has(text.charCodeAt(n - 1))) cut = n - 1;
    }
    // A run at the end that could still grow into a piece of a value.
    cut = Math.min(cut, this.#fragments.opening(text));
    if (cut === n) return 0;
    // Never inside a form, a piece of a value or a key's block whole in the text: the cut goes back to its start, so
    // neither half goes out unmasked (a value's end can be another form's start, and a piece can grow). Nor right after
    // one whose run goes on past the cut: a piece starting there would be one mark with it in the whole text.
    const spans: [number, number][] = text.includes("PRIVATE KEY-----")
      ? [...text.matchAll(PRIVATE_KEY)].map((m) => [m.index, m.index + m[0].length])
      : [];
    for (const [start, end] of this.#spans(text)) spans.push([start, end]);
    if (spans.length === 0) return n - cut;
    const runGoesOn = (at: number) => at > 0 && at < n && isRunChar(text.charCodeAt(at - 1)) && isRunChar(text.charCodeAt(at));
    for (let moved = true; moved; ) {
      moved = false;
      for (const [start, end] of spans)
        if (start < cut && (cut < end || (cut === end && runGoesOn(cut)))) {
          cut = start;
          moved = true;
        }
    }
    return n - cut;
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
