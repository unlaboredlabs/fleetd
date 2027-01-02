// What the check of bot_queries.test.ts and the harness's watch (`watchQueries`) share: whether a statement on rows that
// each belong to a bot says which bot it is about, and the marks in src/ that say why one needn't.
//
// A limited bot's rows are hidden from whoever isn't on it (src/row_rules.ts), so a statement that names no bot silently
// leaves them out for some askers. That is right for what the asker is shown, and wrong for everything else: a limit
// counted without them, a clean-up that passes them by. So a statement does one of three things:
//
// - It names its bot: a value for a column its table's row rule reads, or the id of one row.
// - It runs for every bot, in `forEveryBot` (src/hidden.ts) or under a viewer that is the system.
// - It reads for its asker, who is shown their own part: `only what the asker sees: <why>` in a comment of its function,
//   or at the top of a file that only reads. That never covers a write.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { watched } from "../src/db.ts";
import { RULES } from "../src/row_rules.ts";
import { viewer } from "../src/viewer.ts";

export const ENGINE = join(import.meta.dir, "..");

/** Ids that are of the workspace's own things, not of one bot's. */
const WORKSPACE_IDS = new Set(["team_id", "person_id", "account_id", "connection_id", "profile_id", "installation_id", "device_id", "proposal_id", "update_id", "repo_id"]);
/** What a row is one of besides its ids: the table's whole key next to the workspace. */
const KEYS: Record<string, string[]> = {
  browser_relays: ["token_hash"],
  events: ["seq"],
  lead_follow_up: ["request"],
  lead_unsent_messages: ["unconfirmed_run"],
  machine_runs: ["handle"],
  mcp_oauth: ["state"],
  personal_computer_runs: ["handle"],
  share_link_codes: ["name", "code_hash"],
  share_link_keeps: ["name"],
  share_links: ["name"],
  slot_claims: ["holder"],
  steers: ["request"],
  time_spans: ["id"],
  metric_touches: ["id"],
  train_main_red: ["notice", "notified_request"],
  vault_imports: ["proposal_id"],
};
const isId = (column: string) => /(^|_)n$/.test(column) || (column.endsWith("_id") && !column.endsWith("machine_id") && !WORKSPACE_IDS.has(column)) || /^(\w+_)?(thread|task|order)$/.test(column);
/** The columns its row rule goes by. */
const ofRule = (sql: string) => new Set([...sql.matchAll(/\b(\w*project_id|project_key|project_ref|project|at|scope_id|target|repo|repo_key|pr_key)\b/g)].map((m) => m[1]!));

/** For each table whose rows are each a bot's: whether a value for `column` names one. */
const NAMES = new Map(
  Object.entries(RULES).flatMap(([table, rule]) => {
    if (rule.class === "team") return [];
    const own = ofRule(rule.sql(table));
    return [[table, (column: string) => own.has(column) || isId(column) || (KEYS[table]?.includes(column) ?? false)] as const];
  }),
);
export const ofBots = (table: string): boolean => NAMES.has(table);

const AFTER_TABLE = "where|set|on|join|left|inner|cross|right|full|order|group|limit|for|union|using|returning|and|or|having|window|offset|except|natural|tablesample|values|select|default";
const USES = new RegExp(`\\b(?:from|join|update|using|into)\\s+(?:only\\s+)?(?:lateral\\s+)?([a-z_]\\w*)(?:\\s+(?:as\\s+)?(?!(?:${AFTER_TABLE})\\b)([a-z_]\\w*))?`, "g");

/** An id a row keeps in its data (`data ->> 'taskId'`, `data #>> '{data,changeId}'`), by its name there. */
const KEPT_ID = /(?:\b\w+\.)?\b\w+(?:::jsonb)?(?: ?-> ?'\w+')* ?(?:->> ?'(\w+)'|#>> ?'\{[\w,]*?(\w+)\}')/g;
const SHARED_IDS = new Set(["machineId", "personId", "profileId", "connectionId", "accountId", "deviceId", "repoId"]);
const isKeptId = (name: string) => (name.endsWith("Id") && !SHARED_IDS.has(name)) || name === "helperOf" || ["payerRequest", "fold", "receipt"].includes(name);

/** The rows that are the workspace's own, no bot's: told by a word, as its key has them by an empty bot. */
const WORKSPACES = /\b(\w+\.)?(?:scope|scope_kind) = '(?:hub|global)'/g;

/** A statement's words alone: no comments and quotes, an id kept in the data as a column (`x.kept_id`), and each text in it as `'~'`, or `''` for the empty one. */
const plain = (text: string) =>
  text.replace(/--.*$/gm, "").replace(WORKSPACES, "$1project_id = ''").replace(KEPT_ID, (all, one?: string, path?: string) => (isKeptId((one ?? path)!) ? `${all.match(/^\w+(?=\.)/)?.[0] ?? ""}${/^\w+\./.test(all) ? "." : ""}kept_id` : all)).replace(/"/g, "").replace(/'(?:[^']|'')*'/g, (quoted) => (quoted === "''" ? "''" : "'~'")).replace(/\s+/g, " ").trim().toLowerCase().replace(/\bcase when [^()]+ then (\S+) end\b/g, "$1");

/**
 * The tables of `text` whose rows are each a bot's and of which it names none; empty when it names them all, by a value or
 * through one another. `${}` and `$1` stand for a value. What an `insert` writes names its bot by being written.
 */
export function unnamed(text: string): string[] {
  const sql = plain(text).replace(/\binsert into \w+/g, "insert");
  const temporary = new Set([...sql.matchAll(/(?:\bwith|,) ?(?:recursive )?(\w+) ?(?:\([^()]*\) ?)?as (?:not )?(?:materialized )?\(/g)].map((m) => m[1]!));
  const uses = [...sql.matchAll(USES)].map((m) => ({ table: m[1]!, alias: m[2] ?? m[1]! }));
  for (const m of sql.matchAll(/, ?([a-z_]\w*) ([a-z]\w?)\b(?= ?(?:where|,|on|left|join))/g)) uses.push({ table: m[1]!, alias: m[2]! });
  const rows = uses.filter((use) => NAMES.has(use.table) && !temporary.has(use.table));
  if (rows.length === 0) return [];
  /** The rows column `alias.column` names a bot of. */
  const named = (alias: string | undefined, column: string) => rows.filter((row) => (alias === undefined || row.alias === alias) && NAMES.get(row.table)!(column));

  let byValue = false;
  const tied = new Set<string>();
  const compare = (alias: string | undefined, column: string, to: string) => {
    const found = named(alias, column);
    if (found.length === 0) return;
    for (const row of found) tied.add(row.alias);
    const other = to.match(/^\(? ?(\w+)\.\w+/)?.[1];
    if (other !== undefined && rows.some((row) => row.alias === other)) tied.add(other);
    // A list handed in names each of its own. Any other select in `in (select …)` is looked at itself; a word, a number or null names nobody.
    else if (/^\( ?select (?:jsonb_array_elements_text|unnest)\( ?\$/.test(to) || !/^\(? ?(select\b|null|'~'|true|\d)/.test(to)) byValue = true;
  };
  for (const m of sql.matchAll(/(?:\b(\w+)\.)?\b(\w+)\b(?:::\w+)?\)? ?(?:=|\bin\b) ?(?:any ?)?(?=(\S.{0,40}))/g)) compare(m[1], m[2]!, m[3]!);
  for (const m of sql.matchAll(/(\$\{\}|\$\d+|\b\w+\.\w+)(?:::\w+)? ?= ?(?:any ?\( ?)?(\w+)\.(\w+)/g)) compare(m[2], m[3]!, m[1]!);
  for (const m of sql.matchAll(/\(([^()]*)\) ?(?:=|\bin\b|>|<>) ?(?:any ?)?\( ?(?=(.{0,40}))/g)) {
    for (const one of m[1]!.split(",")) {
      const column = one.trim().match(/^(?:(\w+)\.)?(\w+)$/);
      if (column) compare(column[1], column[2]!, m[2]!);
    }
  }
  for (const m of sql.matchAll(/\busing ?\(([^)]*)\)/g)) for (const column of m[1]!.split(",")) for (const row of named(undefined, column.trim())) tied.add(row.alias);
  for (const m of sql.matchAll(/\bstarts_with\((?:(\w+)\.)?(\w+), ?(?=(.{0,40}))/g)) compare(m[1], m[2]!, m[3]!);
  const loose = rows.filter((row) => !tied.has(row.alias));
  return [...new Set((loose.length > 0 ? loose : byValue ? [] : rows).map((row) => row.table))];
}

/** Whether `text` changes rows that are each a bot's. */
export const writes = (text: string): boolean => [...plain(text).matchAll(/\b(?:insert into|delete from|update)(?: only)? ([a-z_]\w*)/g)].some((m) => NAMES.has(m[1]!));

/** Whether `text` counts rows: `count(…)`, or whether there are more than so many. */
export const counts = (text: string): boolean => /\bcount\(|\boffset (?:\d+|\$\{\}|\$\d+) limit 1\b/.test(plain(text));

/** A function of a file, by its name there (`load`, or `boardTools.cap_set` in an object or a class), and the comments that are its own or the file's. */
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
  const inside = (from: number, to: number) => lines.slice(from, to).flatMap((l) => l.match(/(?:^|\s)(\/\/.*|\/?\*.*)$/)?.[1] ?? []);
  const comments: string[] = lines.slice(0, lines.findIndex((l) => !isComment(l)));
  const outer = startsAt(line - 1, OUTER);
  if (outer < 0) return { file, name: "", comments: comments.join("\n") };
  let name = lines[outer]!.match(OUTER)![1]!;
  comments.push(...commentsAbove(outer));
  const end = endsBefore(outer + 1, OUTER);
  const holder = /^(?:export )?class /.test(lines[outer]!) || (/[{(]$/.test(lines[outer]!) && !/=> ?[{(]$|function/.test(lines[outer]!) && / = /.test(lines[outer]!));
  const member = holder ? startsAt(line - 1, MEMBER, outer + 1) : -1;
  if (member < 0) return { file, name, comments: [...comments, ...inside(outer, end)].join("\n") };
  name += `.${lines[member]!.match(MEMBER)![1]}`;
  comments.push(...commentsAbove(member), ...inside(member, Math.min(endsBefore(member + 1, MEMBER), end)));
  return { file, name, comments: comments.join("\n") };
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
  if (!Array.isArray(words) || !("raw" in words)) return "";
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
