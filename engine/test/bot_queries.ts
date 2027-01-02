// What the check of bot_queries.test.ts and the harness's watch (`watchQueries`) share: whether a statement on rows that
// each belong to a bot says which bot it is about, and the marks in src/ that say why one needn't.
//
// A limited bot's rows are hidden from whoever isn't on it (src/row_rules.ts), so a statement that names no bot silently
// leaves them out for some askers. That is right for what the asker is shown, and wrong for everything else: a limit
// counted without them, a clean-up that passes them by. So a statement does one of three things:
//
// - It names its bot: a value for a column its table's row rule reads, or the id of one row (./bot_statement.ts).
// - It runs for every bot, in `forEveryBot` (src/hidden.ts) or under a viewer that is the system.
// - It reads for its asker, who is shown their own part: `only what the asker sees: <why>` in a comment of its function.
//   That never covers a write.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { watched } from "../src/db.ts";
import { viewer } from "../src/viewer.ts";
import { ofBots, plain, unnamed } from "./bot_statement.ts";

export const ENGINE = join(import.meta.dir, "..");

/** Whether `text` changes rows that are each a bot's. */
export const writes = (text: string): boolean => [...plain(text).matchAll(/\b(?:insert into|delete from|update)(?: only)? ([a-z_]\w*|\$\{\})/g)].some((m) => ofBots(m[1]!));

/** Whether `text` counts rows: `count(…)`, or whether there are more than so many. */
export const counts = (text: string): boolean => /\bcount\(|\boffset (?:\d+|\$\{\}|\$\d+) limit 1\b/.test(plain(text));

/** A function of a file, by its name there (`load`, or `boardTools.cap_set` in an object or a class), and the comments that are its own. */
export type Place = { file: string; name: string; comments: string };

const files = new Map<string, readonly string[]>();
const linesOf = (file: string): readonly string[] => {
  let lines = files.get(file);
  if (!lines) files.set(file, (lines = existsSync(join(ENGINE, file)) ? readFileSync(join(ENGINE, file), "utf8").split("\n") : []));
  return lines;
};
const isComment = (line: string | undefined) => line !== undefined && /^\s*(\/\/|\/\*|\*)/.test(line);
const OUTER = /^(?:export )?(?:default )?(?:async )?(?:function\*?|const|let|class|type|interface) ?(\w+)/;
const MEMBER = /^ {2}(?:(?:private|public|static|readonly|async|get|set) )*\*?["']?([\w$.]+)["']?\s*(?:[:(=<?]|$)/;

/** The function around line `line` (from 1) of `file`, told by how the code stands: declarations at the margin, an object's or a class's members two in. */
export function placeAt(file: string, line: number): Place {
  const lines = linesOf(file);
  const startsAt = (from: number, is: RegExp, until = 0) => {
    for (let i = from; i >= until; i--) if (is.test(lines[i] ?? "")) return i;
    return -1;
  };
  const endsBefore = (from: number, is: RegExp) => {
    for (let i = from; i < lines.length; i++) if (is.test(lines[i]!)) return i;
    return lines.length;
  };
  const commentsAbove = (at: number) => {
    let from = at;
    while (isComment(lines[from - 1])) from--;
    return lines.slice(from, at);
  };
  // What stands right above the next one is the next one's.
  const inside = (from: number, next: number) => lines.slice(from, next - commentsAbove(next).length).flatMap((l) => l.match(/(?:^|\s)(\/\/.*|\/?\*.*)$/)?.[1] ?? []);
  const outer = startsAt(line - 1, OUTER);
  if (outer < 0) return { file, name: "", comments: "" };
  let name = lines[outer]!.match(OUTER)![1]!;
  const end = endsBefore(outer + 1, OUTER);
  const holder = /^(?:export )?class /.test(lines[outer]!) || (/[{(]$/.test(lines[outer]!) && !/=> ?[{(]$|function/.test(lines[outer]!) && / = /.test(lines[outer]!));
  const member = holder ? startsAt(line - 1, MEMBER, outer + 1) : -1;
  // What stands above an object or a class covers none of its members.
  const at = member < 0 ? outer : member;
  if (member >= 0) name += `.${lines[member]!.match(MEMBER)![1]}`;
  const own = holder && member < 0 ? [] : [...commentsAbove(at), ...inside(at, member < 0 ? end : Math.min(endsBefore(member + 1, MEMBER), end))];
  return { file, name, comments: own.join("\n") };
}

/**
 * Whether a comment of `place` says that `text` is read for its asker. Never for what writes: that names its bot or runs
 * for every one. What counts needs `, counts too`: a number shown to the asker is theirs, one that decides a limit isn't.
 */
export function marked(place: Place, text: string): boolean {
  const mark = place.comments.match(/\bonly what the asker sees(, counts too)?: *\S/i);
  return mark !== null && !writes(text) && (mark[1] !== undefined || !counts(text));
}

/** Each query made so far, by what made it: one put into another is that other's words. */
const made = new WeakMap<object, readonly unknown[]>();
/** The text of a statement from what made it, `${}` for a value. */
function textOf(args: readonly unknown[]): string {
  const [words, ...values] = args;
  if (typeof words === "string") return words;
  // A list of values, or the columns of a row.
  if (!Array.isArray(words) || !("raw" in words)) return "(${})";
  return words.reduce<string>((text, word, i) => {
    const value = values[i - 1];
    const query = typeof value === "object" && value !== null ? made.get(value) : undefined;
    return `${text}${query ? textOf(query) : "${}"}${word}`;
  }, "").slice("${}".length);
}

const known = new Map<string, boolean>();
/** What was asked for a person, a bot or a connector and says no bot, not yet known to be part of another query. */
const loose = new Map<unknown, { text: string; at: string }>();
const SRC = join(ENGINE, "src/");
/** The line of src/ that made the statement, or with `caller` the one that called its function; undefined for a test's own. */
function madeAt(caller = false): { file: string; line: number } | undefined {
  const frames = new Error().stack?.split("\n").filter((line) => /\.ts:\d+/.test(line) && !line.includes(import.meta.path) && !line.includes(`${SRC}db.ts`));
  const at = frames?.[caller ? 1 : 0]?.match(/(\/[^()]*\.ts):(\d+)/);
  return at?.[1]!.startsWith(SRC) ? { file: at[1]!.slice(ENGINE.length + 1), line: Number(at[2]) } : undefined;
}

watched.statement = (query, args, who) => {
  if (typeof query !== "object" || query === null) return;
  made.set(query, args);
  for (const value of args.slice(1)) loose.delete(value);
  if (!who || who.kind === "system" || viewer()?.kind === "system") return;
  const text = textOf(args);
  let names = known.get(text);
  if (names === undefined) known.set(text, (names = unnamed(text).length === 0));
  if (names) return;
  const at = madeAt();
  if (!at) return;
  const place = placeAt(at.file, at.line);
  // Words handed to a function that only adds to them (src/vault/store.ts `select`) are its caller's.
  const by = typeof args[0] === "string" ? madeAt(true) : undefined;
  if (!marked(place, text) && !(by && marked(placeAt(by.file, by.line), text))) loose.set(query, { text, at: `${at.file}:${at.line} ${place.name}` });
};

/** What was asked so since this was last called, and how to put it right; undefined with nothing. */
export function unnamedAsked(): string | undefined {
  const found = new Map([...loose.values()].map(({ at, text }) => [at, text.replace(/\s+/g, " ").trim().slice(0, 200)]));
  loose.clear();
  if (found.size === 0) return undefined;
  return `${found.size} statement(s) ran for a person, a bot or a connector on rows that each belong to a bot, and say of which bot nowhere, so a limited bot's are left out without a word. Name the bot, run it in forEveryBot (src/hidden.ts), or, if it only reads what its asker is shown, write "only what the asker sees: <why>" in a comment of its function:\n${[...found].map(([at, text]) => `  ${at}: ${text}`).join("\n")}`;
}
