// fleetd's numbered ids as agents and leads write them in text a person reads ("T5945 finished W890"): the apps show
// known names (the renderer's RefChip, the phone's Name) and leave other ids as written.

/** What a numbered id names. */
export type RefKind = "agent" | "order" | "decision" | "request" | "ask" | "message" | "steer" | "change" | "claim" | "file";

const KIND: Readonly<Record<string, RefKind>> = {
  T: "agent",
  W: "order",
  D: "decision",
  Q: "request",
  N: "ask",
  M: "message",
  S: "steer",
  X: "change",
  C: "claim",
  F: "file",
};

/** A chip's word for its kind, in its tooltip beside the id: "Agent T12". */
export const REF_NOUN: Readonly<Record<RefKind, string>> = {
  agent: "Agent",
  order: "Order",
  decision: "Decision",
  request: "Request",
  ask: "Question",
  message: "Message",
  steer: "Steer",
  change: "Change",
  claim: "Claim",
  file: "File",
};

export interface Ref {
  readonly id: string;
  readonly kind: RefKind;
}

// A whole token: not inside a branch (fleetd/T12-x), a path, a hash (#T1), a mention or a longer word. T, W, D and F
// are ours from one digit (a young workspace's D5 or F2); the rest also name everyday things at one digit (an M1 Mac,
// Q4, S3, R2), so they need two.
const REF = /(?<![\w\p{L}#@/.\\-])([TWDQNMSXCF])([1-9]\d{0,7})(?![\w\p{L}-]|\.\w)/gu;
// A short id followed by a capitalized word on the same line may be part of a name ("T3 Code").
// Prefer leaving a real id visible to rewriting the name. A second id ("T3 W2") isn't a word here.
// "agent T3 Monday" names the agent, but in "show the agent T3 Code's policy" the name owns the policy.
const NAME_FOLLOWS = /^[^\S\r\n]+\p{Lu}\p{L}+(['’]s\b)?/u;
// Mixed-case names and longer all-caps terms can introduce models ("ThinkPad T480", "SSD T3").
// Two-letter abbreviations often act as verbs before a real reference ("CC T480", "QA W2").
const PREVIOUS_WORD = /(?:^|[^\p{L}\p{N}_])(\p{L}+)[^\S\r\n]+$/u;

/** Where a formatted run sits in the visible text, so emphasis doesn't split a name. */
export interface RefContext {
  readonly text: string;
  readonly offset: number;
}

export function refContexts(parts: readonly string[], parent?: RefContext): RefContext[] {
  const text = parent?.text ?? parts.join("");
  let offset = parent?.offset ?? 0;
  return parts.map((part) => {
    const start = offset;
    offset += part.length;
    return { text, offset: start };
  });
}

// Two-digit tokens that are something else first: the X11 display server. (F12 is a file far more often than a key in
// what agents write: the lead names attachments so.)
const NOT_OURS = new Set(["X11"]);

const FROM_ONE: ReadonlySet<RefKind> = new Set(["agent", "order", "decision", "file"]);

const kindOf = (letter: string, digits: string): RefKind | undefined => {
  const kind = KIND[letter];
  if (kind === undefined) return undefined;
  if (!FROM_ONE.has(kind) && digits.length < 2) return undefined;
  return NOT_OURS.has(`${letter}${digits}`) ? undefined : kind;
};

/** The id's kind when `text` is exactly one id (an inline code span of one), else undefined. */
export const refOf = (text: string): RefKind | undefined => {
  const m = /^([TWDQNMSXCF])([1-9]\d{0,7})$/u.exec(text.trim());
  return m === null ? undefined : kindOf(m[1] ?? "", m[2] ?? "");
};

// A person fleetd names in a line of its own, as a mention (the hub's people/mention.ts): `[Ada](person:p_1)`.
// It reads as the name alone, and nothing in the name is an id: "Check T6168" is a person, not an agent.
const MENTION = /\[((?:\\[\\[\]]|[^\\[\]\n])*)\]\(person:[\w-]*\)/gu;
const unescaped = (name: string) => name.replace(/\\([\\[\]])/gu, "$1");

/** The person's mention `text` starts with: their name, and how long the mention is. */
export const mentionAt = (text: string): { name: string; length: number } | undefined => {
  const m = new RegExp(`^${MENTION.source}`, "u").exec(text);
  return m === null ? undefined : { name: unescaped(m[1] ?? ""), length: m[0].length };
};

/**
 * `text` as runs of words and ids, in order; text with no id is one run, itself. A person's mention is in the words as
 * their name.
 */
export function splitRefs(text: string, context?: RefContext): Array<string | Ref> {
  const named = [...text.matchAll(MENTION)].map((m) => ({ start: m.index, end: m.index + m[0].length, name: unescaped(m[1] ?? "") }));
  const out: Array<string | Ref> = [];
  const say = (words: string) => {
    if (words === "") return;
    const at = out.length - 1;
    if (typeof out[at] === "string") out[at] += words;
    else out.push(words);
  };
  let last = 0;
  // The words from `last` to `end`, each mention in them as its name.
  const wordsTo = (end: number) => {
    for (const n of named) {
      if (n.start < last || n.start >= end) continue;
      say(text.slice(last, n.start));
      say(n.name);
      last = n.end;
    }
    say(text.slice(last, end));
    last = end;
  };
  for (const m of text.matchAll(REF)) {
    if (named.some((n) => m.index >= n.start && m.index < n.end)) continue;
    const digits = m[2] ?? "";
    const kind = kindOf(m[1] ?? "", digits);
    if (kind === undefined) continue;
    const end = m.index + m[0].length;
    const words = context?.text ?? text;
    const start = (context?.offset ?? 0) + m.index;
    const before = PREVIOUS_WORD.exec(words.slice(Math.max(0, start - 64), start))?.[1] ?? "";
    const explicit = before.toLowerCase() === REF_NOUN[kind].toLowerCase();
    if (!explicit && /\p{Ll}\p{Lu}|^\p{Lu}{3,}$/u.test(before)) continue;
    const name = digits.length <= 2 ? NAME_FOLLOWS.exec(words.slice(start + m[0].length)) : null;
    if (name !== null && (!explicit || name[1] !== undefined)) continue;
    wordsTo(m.index);
    out.push({ id: m[0], kind });
    last = end;
  }
  wordsTo(text.length);
  return out.length === 0 ? [text] : out;
}

/** `text`'s words as the apps read them: each person's mention as their name, ids as written. */
export const shownWords = (text: string): string => splitRefs(text).map((r) => (typeof r === "string" ? r : r.id)).join("");

/** Whether `text` holds an id the apps would show as a chip. */
export const hasRefs = (text: string): boolean => splitRefs(text).some((r) => typeof r !== "string");
