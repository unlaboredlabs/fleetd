// `{{name}}` templates, pure: rendering, the refs that name a text, the
// warnings an edit gets, and the 3-way merge an override gets when a release changes its default.
import type { PromptWarning, SafetyRule } from "../../shared/contracts.ts";
import { budget, codePointLength, placeholdersOfCached, type RegistryEntry } from "./entry.ts";

/** What `git hash-object <file>` prints for these bytes. */
export function gitBlobSha(content: string): string {
  const bytes = Buffer.from(content);
  return new Bun.CryptoHasher("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

/** `<id>@<first 10 hex of the text's git blob SHA>`. */
export const refOf = (id: string, text: string) => `${id}@${gitBlobSha(text).slice(0, 10)}`;

function isWs(s: string, i: number): boolean {
  const c = s.charCodeAt(i);
  if (c <= 32) return c === 32 || c === 9 || c === 10 || c === 13 || c === 11 || c === 12;
  if (c < 128) return false;
  return /\s/u.test(s.charAt(i));
}

/** The same words in the same order, whatever the whitespace between them. */
export function sameWords(a: string, b: string): boolean {
  if (a === b) return true;
  const la = a.length;
  const lb = b.length;
  let ia = 0;
  let ib = 0;
  for (;;) {
    while (ia < la && isWs(a, ia)) ia++;
    while (ib < lb && isWs(b, ib)) ib++;
    if (ia >= la || ib >= lb) return ia >= la && ib >= lb;
    const sa = ia;
    const sb = ib;
    while (ia < la && !isWs(a, ia)) ia++;
    while (ib < lb && !isWs(b, ib)) ib++;
    const wa = ia - sa;
    if (wa !== ib - sb) return false;
    for (let k = 0; k < wa; k++) {
      if (a.charCodeAt(sa + k) !== b.charCodeAt(sb + k)) return false;
    }
  }
}

const isName = (s: string) => /^[A-Za-z][A-Za-z0-9_]*$/.test(s);

export type Vars = Record<string, string | number>;

/**
 * One pass over `template`: each `{{name}}` with a value is replaced, any other is left as written. Values are never
 * scanned. One trailing newline of the file is dropped.
 */
export function render(template: string, vars: Vars): string {
  const src = template.endsWith("\n") ? template.slice(0, -1) : template;
  let pos = 0;
  let start = src.indexOf("{{");
  if (start < 0) return src;
  let out = "";
  while (start >= 0) {
    out += src.slice(pos, start);
    const afterStart = start + 2;
    const end = src.indexOf("}}", afterStart);
    if (end >= 0) {
      const name = src.slice(afterStart, end);
      if (isName(name) && Object.hasOwn(vars, name)) {
        out += String(vars[name]);
        pos = end + 2;
        start = src.indexOf("{{", pos);
        continue;
      }
    }
    out += "{{";
    pos = afterStart;
    start = src.indexOf("{{", pos);
  }
  return out + src.slice(pos);
}

/** Every `{{name}}` in `text`, in order, each once. */
export function placeholdersIn(text: string): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  let pos = 0;
  for (;;) {
    const start = text.indexOf("{{", pos);
    if (start < 0) break;
    const afterStart = start + 2;
    const end = text.indexOf("}}", afterStart);
    if (end >= 0) {
      const name = text.slice(afterStart, end);
      if (isName(name)) {
        if (!seen.has(name)) {
          seen.add(name);
          names.push(name);
        }
        pos = end + 2;
        continue;
      }
    }
    pos = afterStart;
  }
  return names;
}

const RULE_REGEX = new Map<string, RegExp | null>();
const DEFAULT_ACTIVE_RULES = new WeakMap<RegistryEntry, readonly SafetyRule[]>();

function ruleRegex(needle: string): RegExp | null {
  let re = RULE_REGEX.get(needle);
  if (re !== undefined) return re;
  try {
    re = new RegExp(needle, "iu");
  } catch {
    re = null;
  }
  RULE_REGEX.set(needle, re);
  return re;
}

export function rulePresent(needle: string, text: string): boolean {
  const re = ruleRegex(needle);
  return re !== null && re.test(text);
}

function defaultActiveRules(entry: RegistryEntry): readonly SafetyRule[] {
  let active = DEFAULT_ACTIVE_RULES.get(entry);
  if (active) return active;
  active = entry.rules.filter((r) => rulePresent(r.needle, entry.default));
  DEFAULT_ACTIVE_RULES.set(entry, active);
  return active;
}

/** What an edit of `entry` to `text` may break. Never a refusal. */
export function warnings(entry: RegistryEntry, text: string, ruleResults?: ReadonlyMap<string, boolean>): PromptWarning[] {
  const out: PromptWarning[] = [];
  const declared = placeholdersOfCached(entry);
  const used = placeholdersIn(text);
  const usedSet = new Set(used);
  const declaredSet = new Set<string>();
  for (const p of declared) {
    declaredSet.add(p.name);
    if (p.required && !usedSet.has(p.name)) {
      out.push({
        code: "placeholder_missing",
        message: `{{${p.name}}} is gone: the model no longer gets ${p.description}.`,
        placeholder: p.name,
      });
    }
  }
  for (const name of used) {
    if (!declaredSet.has(name)) {
      out.push({
        code: "placeholder_unknown",
        message: `fleetd does not fill in {{${name}}} here; the model reads it as written.`,
        placeholder: name,
      });
    }
  }
  for (const rule of defaultActiveRules(entry)) {
    const present = ruleResults !== undefined ? (ruleResults.get(rule.id) ?? false) : rulePresent(rule.needle, text);
    if (!present) {
      const consequence =
        rule.enforced === "code"
          ? "fleetd still enforces this; agents will hit refusals they were not warned about"
          : "nothing else enforces this";
      out.push({
        code: "safety_rule_missing",
        message: `The text no longer carries the rule "${rule.label}" (${rule.id}): ${consequence}.`,
        rule: rule.id,
        enforced: rule.enforced,
      });
    }
  }
  const len = codePointLength(text);
  const max = budget(entry);
  if (len > max) {
    out.push({
      code: "too_long",
      message: `${len} characters, past the ${max} this prompt is sized for; every session that gets it pays for it.`,
    });
  }
  return out;
}

// ---- merge: a line diff3 (diffy's `merge`, ours = yours, theirs = the new default) ----

function lines(s: string): string[] {
  if (s === "") return [];
  const out: string[] = [];
  let start = 0;
  for (;;) {
    const nl = s.indexOf("\n", start);
    if (nl < 0) {
      if (start < s.length) out.push(s.slice(start));
      break;
    }
    out.push(s.slice(start, nl + 1));
    start = nl + 1;
    if (start >= s.length) break;
  }
  return out;
}

/** Pairs of equal line indices (a, b), increasing: the longest common subsequence, with identical tie-breaking. */
function lcsMap(a: Int32Array, b: Int32Array): Int32Array {
  const n = a.length;
  const m = b.length;
  const match = new Int32Array(n).fill(-1);
  // Common prefix is always matched 1:1 by forward greedy reconstruction.
  let pref = 0;
  while (pref < n && pref < m && a[pref] === b[pref]) {
    match[pref] = pref;
    pref++;
  }
  if (pref === n || pref === m) return match;

  // Common suffix can be matched 1:1 without changing tie-breaking when the suffix line
  // does not appear in the unmatched middle of either array.
  let endA = n;
  let endB = m;
  let suf = 0;
  while (endA - suf > pref && endB - suf > pref && a[endA - 1 - suf] === b[endB - 1 - suf]) suf++;
  if (suf > 0) {
    // Only trim suffix lines that do not occur in a[pref..endA-trim] or b[pref..endB-trim].
    const midA = new Set<number>();
    const midB = new Set<number>();
    for (let i = pref; i < endA - suf; i++) midA.add(a[i] as number);
    for (let j = pref; j < endB - suf; j++) midB.add(b[j] as number);
    let safeSuf = 0;
    for (let s = 1; s <= suf; s++) {
      const id = a[endA - s] as number;
      if (midA.has(id) || midB.has(id)) {
        // Any earlier suffix line may still interact with this line, so stop trimming here.
        break;
      }
      safeSuf = s;
    }
    for (let s = 1; s <= safeSuf; s++) match[endA - s] = endB - s;
    endA -= safeSuf;
    endB -= safeSuf;
  }

  const rn = endA - pref;
  const rm = endB - pref;
  if (rn === 0 || rm === 0) return match;

  const stride = rm + 1;
  const dp = new Uint32Array((rn + 1) * stride);
  for (let i = rn - 1; i >= 0; i--) {
    const ai = a[pref + i] as number;
    const rowOff = i * stride;
    const nextRowOff = rowOff + stride;
    for (let j = rm - 1; j >= 0; j--) {
      if (ai === (b[pref + j] as number)) {
        dp[rowOff + j] = (dp[nextRowOff + j + 1] as number) + 1;
      } else {
        const down = dp[nextRowOff + j] as number;
        const right = dp[rowOff + j + 1] as number;
        dp[rowOff + j] = down >= right ? down : right;
      }
    }
  }
  let i = 0;
  let j = 0;
  while (i < rn && j < rm) {
    if (a[pref + i] === b[pref + j]) {
      match[pref + i] = pref + j;
      i++;
      j++;
    } else if ((dp[(i + 1) * stride + j] as number) >= (dp[i * stride + j + 1] as number)) {
      i++;
    } else {
      j++;
    }
  }
  return match;
}

/** A line 3-way merge of `base` → `current` into `yours`: the text, and whether it has conflict markers. */
export function merge(base: string, current: string, yours: string): { text: string; conflicts: boolean } {
  if (yours === base) return { text: current, conflicts: false };
  if (current === base || yours === current) return { text: yours, conflicts: false };

  const o = lines(base);
  const a = lines(yours);
  const b = lines(current);

  let pref = 0;
  while (pref < o.length && pref < a.length && pref < b.length && o[pref] === a[pref] && o[pref] === b[pref]) pref++;

  const oRem = o.length - pref;
  const aRem = a.length - pref;
  const bRem = b.length - pref;

  // Intern lines to small ints for fast LCS DP.
  const ids = new Map<string, number>();
  let nextId = 0;
  const intern = (arr: string[], from: number, len: number): Int32Array => {
    const out = new Int32Array(len);
    for (let k = 0; k < len; k++) {
      const s = arr[from + k] as string;
      let id = ids.get(s);
      if (id === undefined) {
        id = nextId++;
        ids.set(s, id);
      }
      out[k] = id;
    }
    return out;
  };

  const oi = intern(o, pref, oRem);
  const ai = intern(a, pref, aRem);
  const bi = intern(b, pref, bRem);

  const ma = lcsMap(oi, ai);
  const mb = lcsMap(oi, bi);

  const chunks: string[] = [];
  for (let p = 0; p < pref; p++) chunks.push(o[p] as string);

  let conflicts = false;
  let io = pref;
  let ia = pref;
  let ib = pref;
  const joinRange = (arr: string[], from: number, to: number) => {
    if (from >= to) return "";
    if (from + 1 === to) return arr[from] as string;
    return arr.slice(from, to).join("");
  };
  const flush = (eo: number, ea: number, eb: number) => {
    const so = joinRange(o, io, eo);
    const sa = joinRange(a, ia, ea);
    const sb = joinRange(b, ib, eb);
    if (sa === so) {
      if (sb) chunks.push(sb);
    } else if (sb === so || sa === sb) {
      if (sa) chunks.push(sa);
    } else {
      conflicts = true;
      const nl = (s: string) => (s === "" || s.endsWith("\n") ? s : `${s}\n`);
      chunks.push(`<<<<<<< ours\n${nl(sa)}||||||| original\n${nl(so)}=======\n${nl(sb)}>>>>>>> theirs\n`);
    }
  };
  for (let k = 0; k < oRem; k++) {
    const rja = ma[k] as number;
    const rjb = mb[k] as number;
    if (rja < 0 || rjb < 0) continue;
    const ja = pref + rja;
    const jb = pref + rjb;
    if (ja < ia || jb < ib) continue;
    flush(pref + k, ja, jb);
    chunks.push(o[pref + k] as string);
    io = pref + k + 1;
    ia = ja + 1;
    ib = jb + 1;
  }
  flush(o.length, a.length, b.length);
  return { text: chunks.join(""), conflicts };
}
