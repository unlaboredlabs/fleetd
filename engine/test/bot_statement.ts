// Whether a statement says which bot its rows are of, told from its own conditions: each `select`, `update` and `delete`
// in it is looked at by itself. A row is named by a value for one of its bot's columns or for an id of one thing of a
// bot's, or by standing beside a named row that way (`t.task_id = c.task_id`). One side of an `or`, what a `left join`
// joins to, a `not exists`, what an update writes and the select's list name no row of the query around them.
import { RULES } from "../src/row_rules.ts";

/** The ids that are of one thing of one bot's. A computer, a person, a key or a link has rows of many bots. */
const IDS = new Set(
  `add_id ask_request automation_id batch_n change_id change_n check_id check_task client_request_id comment_id delivery_run_id draft_id from_task from_thread kept_id
   last_run_id message_id message_n n notified_request order_n origin_thread parent_id patch_id place_id project_id question_id request request_id request_n rides_with run_id session_id
   span_id steer_id steer_n switch_id task task_id task_n thread thread_id trigger_id wait_id wake_id wake_request watch_id workstream_id write_id`.split(/\s+/),
);
/** What a row is one of besides its ids: the table's whole key next to the workspace. */
const KEYS: Record<string, string[]> = {
  browser_relays: ["token_hash"],
  decisions: ["scope_id"],
  events: ["seq"],
  lead_unsent_messages: ["unconfirmed_run"],
  machine_runs: ["handle"],
  mcp_oauth: ["state"],
  personal_computer_runs: ["handle"],
  share_link_codes: ["code_hash", "name"],
  share_link_keeps: ["name"],
  share_links: ["name"],
  slot_claims: ["holder"],
  time_spans: ["id"],
  metric_touches: ["id"],
  train_main_red: ["notice"],
  vault_items: ["item_id"],
  vault_imports: ["proposal_id"],
};
/** The columns its row rule goes by. */
const ofRule = (sql: string) => new Set([...sql.matchAll(/\b(\w*project_id|project_key|project_ref|project|at|scope_id|target|repo|repo_key|pr_key)\b/g)].map((m) => m[1]!));
/** For each table whose rows are each a bot's: whether a value for `column` names one. */
const NAMES = new Map(
  Object.entries(RULES).flatMap(([table, rule]) => {
    if (rule.class === "team") return [];
    const own = ofRule(rule.sql(table));
    return [[table, (column: string) => own.has(column) || IDS.has(column) || (KEYS[table]?.includes(column) ?? false)] as const];
  }),
);
export const ofBots = (table: string): boolean => NAMES.has(table);
/** A table the scan couldn't read stands as a value (./bot_queries_scan.ts): it may be any, so it is held to what every bot's rows are. */
const UNREAD = "${}";
NAMES.set(UNREAD, (column) => IDS.has(column) || /^(?:\w+_)?project_(?:id|key)$/.test(column));

/** An id a row keeps in its data (`data ->> 'taskId'`, `data #>> '{data,changeId}'`), by its name there. */
const KEPT_ID = /(?:\b\w+\.)?\b\w+(?:::jsonb)?(?: ?-> ?'\w+')* ?(?:->> ?'(\w+)'|#>> ?'\{[\w,]*?(\w+)\}')/g;
const SHARED_IDS = new Set(["machineId", "personId", "profileId", "connectionId", "accountId", "deviceId", "repoId", "computerId", "runnerId", "instanceId", "labelId", "linkId", "jobId", "keyId"]);
const isKeptId = (name: string) => (name.endsWith("Id") && !SHARED_IDS.has(name)) || name === "helperOf" || ["payerRequest", "fold", "receipt"].includes(name);
/** The rows that are the workspace's or a person's own, no bot's: told by a word, as their key has them by an empty bot. */
const WORKSPACES = /\b(\w+\.)?(?:scope|scope_kind) = '(?:hub|global|person)'/g;
/** A statement's words alone: no comments, casts and quotes, an id kept in the data as a column (`x.kept_id`), and each text in it as `'~'`, or `''` for the empty one. */
export const plain = (text: string): string =>
  text
    .replace(/--.*$/gm, "")
    .replace(WORKSPACES, "$1project_id = ''")
    .replace(KEPT_ID, (all, one?: string, path?: string) => (isKeptId((one ?? path)!) ? `${/^\w+\./.test(all) ? all.match(/^\w+\./)![0] : ""}kept_id` : all))
    .replace(/"/g, "")
    .replace(/'(?:[^']|'')*'/g, (quoted) => (quoted === "''" ? "''" : "'~'"))
    .replace(/::\s*\w+(?:\[\])?/g, "")
    .replace(/\s+at time zone\b/gi, " ||")
    .replace(/\bis not distinct from\b/gi, "=")
    .replace(/\bis distinct from\b/gi, "<>")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

/** A word, or what stands in brackets or between `case` and `end`. */
type Word = string | Word[];
function read(sql: string): Word[] {
  const root: Word[] = [];
  const open: Word[][] = [root];
  for (const [word] of sql.matchAll(/'~'|''|\$\{\}|\$\d+|[\w]+(?:\.[\w*]+)*|[()[\],]|[^\s\w()[\],'$]+/g)) {
    const at = open[open.length - 1]!;
    if (word === "(" || word === "[" || word === "case") {
      const inside: Word[] = word === "case" ? ["case"] : [];
      at.push(inside);
      open.push(inside);
    } else if (word === ")" || word === "]" || (word === "end" && at[0] === "case")) {
      if (open.length > 1) open.pop();
    } else at.push(word);
  }
  return root;
}
const split = (words: Word[], by: string): Word[][] => {
  const parts: Word[][] = [[]];
  for (const word of words) if (word === by) parts.push([]); else parts[parts.length - 1]!.push(word);
  return parts;
};
const VERBS = new Set<Word>(["select", "with", "insert", "update", "delete", "values"]);
/** Brackets around one query, or around brackets around it. */
const isQuery = (word: Word | undefined): word is Word[] => Array.isArray(word) && (VERBS.has(word[0]!) || (isQuery(word[0]) && (word.length === 1 || SETS.has(word[1]!))));
const SETS = new Set<Word>(["union", "except", "intersect"]);

/** A table, query or function in a `from`, by what it is called there. */
type Use = { table: string; alias: string; query?: Scope[]; of?: Common; from?: Word[] };
/** A query named before the statement: whether its own words name its rows, and the uses of it that don't. */
type Common = { name: string; scopes: Scope[]; named: boolean; loose: number; uses: number };
/** One `select`, `update` or `delete`: what it reads, and the conditions of it. */
type Scope = { around?: Scope; commons: Common[]; uses: Use[]; joined: Set<Use>; gives: Word[]; where: Word[][]; maybe: Word[][]; inner: Inner[] };
/** A query in a condition or a column, and what is looked for in it (`x in (select …)`, `x not in (select …)`). */
type Inner = { scopes: Scope[]; query: Word[]; of: Word[] };

const CLAUSES = new Set<Word>(["select", "from", "where", "group", "order", "having", "limit", "offset", "window", "returning", "set", "for", "fetch", "values", "using"]);
const JOINS = new Set<Word>(["join", "left", "right", "full", "inner", "cross", "natural", "outer"]);

const scoped = new WeakMap<Word[], Scope[]>();
/** The queries `words` are, one for each side of a `union`: the same ones each time it is asked. */
function scopesOf(words: Word[], around?: Scope): Scope[] {
  let scopes = scoped.get(words);
  if (!scopes) scoped.set(words, (scopes = sidesOf(words, around)));
  return scopes;
}
function sidesOf(words: Word[], around?: Scope): Scope[] {
  const commons: Common[] = [];
  let at = 0;
  const holder: Scope = { ...(around ? { around } : {}), commons, uses: [], joined: new Set(), gives: [], where: [], maybe: [], inner: [] };
  if (words[0] === "with") {
    at = words[1] === "recursive" ? 2 : 1;
    // A `with` of pieces the scan couldn't read, each looked at where it is written, or of no statement at all.
    const unread = () => { const next = words.findIndex((word, i) => i >= at && VERBS.has(word)); at = next < 0 ? words.length : next; };
    for (;;) {
      if (words[at + 1] !== "as" && !(Array.isArray(words[at + 1]) && words[at + 2] === "as")) { unread(); break; }
      const common: Common = { name: words[at] as string, scopes: [], named: true, loose: 0, uses: 0 };
      while (words[at] !== "as") at++;
      while (at < words.length && !Array.isArray(words[at])) at++;
      if (at === words.length) break;
      // One that goes on from itself is named as its first part is.
      if (words[1] === "recursive") commons.push(common);
      common.scopes = scopesOf(words[at++] as Word[], holder);
      if (words[1] !== "recursive") commons.push(common);
      common.named = common.scopes.every((one) => given(one, new Links()));
      if (words[at] !== ",") break;
      at++;
    }
  }
  const sides: Word[][] = [[]];
  for (const word of words.slice(at)) if (SETS.has(word)) sides.push([]); else if (!(word === "all" && sides.length > 1 && sides[sides.length - 1]!.length === 0)) sides[sides.length - 1]!.push(word);
  const scopes = sides.flatMap((side) => (isQuery(side[0]) ? scopesOf(side[0], holder) : [scopeOf(side, holder)]));
  // With the last, so that they are looked at once every use of them is known.
  scopes[scopes.length - 1]!.commons.push(...commons);
  return scopes;
}

function scopeOf(words: Word[], around: Scope): Scope {
  const scope: Scope = { around, commons: [], uses: [], joined: new Set(), gives: [], where: [], maybe: [], inner: [] };
  let at = 0;
  if (words[0] === "insert") {
    // What it writes names its bot by being written; what it reads for it is a query like any.
    at = words.findIndex((word, i) => i > 0 && (word === "select" || word === "values" || word === "with" || isQuery(word)));
    if (at < 0) return scope;
    if (words[at] === "with" || isQuery(words[at])) {
      const query = isQuery(words[at]) ? (words[at] as Word[]) : words.slice(at);
      scope.inner.push({ scopes: scopesOf(query, around), query, of: [] });
      return scope;
    }
  }
  const clauses: { kind: Word; words: Word[] }[] = [];
  for (const word of words.slice(at)) {
    const last = clauses[clauses.length - 1];
    // `using (…)` is a join's; `for update` begins nothing, and what follows `on conflict` is of the row written.
    if (word === "on" && words[0] === "insert" && last !== undefined && last.kind !== "from" && last.kind !== "using") clauses.push({ kind: "conflict", words: [] });
    else if (last?.kind === "conflict") last.words.push(word);
    else if (word === "update" && clauses.length > 0) last!.words.push(word);
    else if (word === "update" || word === "delete" || CLAUSES.has(word)) {
      if (word === "using" && last?.kind === "from" && words[0] !== "delete") last.words.push(word);
      else clauses.push({ kind: word, words: [] });
    } else if (last) last.words.push(word);
  }
  for (const { kind, words: of } of clauses) {
    if (kind === "from" || kind === "update" || (kind === "using" && words[0] === "delete")) readFrom(scope, of);
    else if (kind === "where") scope.where.push(of);
    else {
      if (kind === "select") scope.gives = of;
      findInner(scope, of);
    }
  }
  return scope;
}

function readFrom(scope: Scope, words: Word[]): void {
  let at = 0, left = false, from: Use | undefined;
  while (at < words.length) {
    const word = words[at]!;
    if (word === ",") { left = false; at++; }
    else if (JOINS.has(word)) {
      if (word === "left" || word === "full") left = true;
      else if (word === "inner" || word === "cross") left = false;
      at++;
    } else if (word === "on" || word === "using") {
      const end = words.findIndex((next, i) => i > at && (next === "," || (JOINS.has(next) && !(Array.isArray(words[i + 1]) && next !== "join"))));
      let condition = words.slice(at + 1, end < 0 ? undefined : end);
      if (word === "using") {
        // `using (a, b)`: both sides' own.
        const before = scope.uses[scope.uses.indexOf(from!) - 1];
        condition = (condition[0] as Word[]).filter((column) => column !== ",").flatMap((column, i) => [...(i ? ["and"] : []), `${from!.alias}.${column as string}`, "=", `${before?.alias}.${column as string}`]);
      }
      (left ? scope.maybe : scope.where).push(condition);
      left = false;
      at = end < 0 ? words.length : end;
    } else if (word === "only" || word === "lateral") at++;
    else {
      const use: Use = { table: typeof word === "string" ? word : "", alias: "" };
      at++;
      if (isQuery(word)) use.query = scopesOf(word, scope);
      else if (Array.isArray(words[at])) use.from = words[at++] as Word[];
      if (words[at] === "with") at += 2;
      if (words[at] === "as") at++;
      const named = typeof words[at] === "string" && /^[a-z_]\w*$/.test(words[at] as string) && !JOINS.has(words[at]!) && !["on", "using", "tablesample"].includes(words[at] as string);
      use.alias = named ? (words[at++] as string) : use.table;
      if (Array.isArray(words[at])) at++;
      if (!use.query && !use.from) use.of = commonOf(scope, use.table);
      scope.uses.push(use);
      if (left) scope.joined.add(use);
      if (left && word !== "" && (words[at] !== "on" && words[at] !== "using")) left = false;
      from = use;
      if (use.from) findInner(scope, use.from);
      continue;
    }
  }
}
function commonOf(scope: Scope, name: string): Common | undefined {
  for (let one: Scope | undefined = scope; one; one = one.around) {
    const found = one.commons.find((common) => common.name === name);
    if (found) return found;
  }
  return undefined;
}
/** Adds the queries anywhere in `words`. */
function findInner(scope: Scope, words: Word[]): void {
  for (const [i, word] of words.entries()) {
    if (isQuery(word)) {
      const before = words.slice(0, i);
      const from = before.findLastIndex((each) => ["and", "or", "not", "where", "when", "then", "else", "select", ","].includes(each as string) && each !== before[before.length - 2]);
      const of = before[before.length - 1] === "in" ? before.slice(from + 1, before[before.length - 2] === "not" ? -2 : -1) : [];
      scope.inner.push({ scopes: scopesOf(word, scope), query: word, of });
    } else if (Array.isArray(word)) findInner(scope, word);
  }
}

const isRow = (use: Use): boolean => !use.from;
/** Whether a value for `column` says which rows of `use` are meant; of a table that is no bot's, by what its rows are told apart by. */
const names = (use: Use, column: string): boolean =>
  (use.query || use.of ? undefined : NAMES.get(use.table))?.(column) ?? (IDS.has(column) || /^(?:\w+_)?project_(?:id|key)$/.test(column) || (!use.query && !use.of && /^(?:\w+_(?:id|hash)|id|n|url|name|key|handle|holder)$/.test(column)));

/** Which rows are named when which others are, and which by a value. */
const VALUE = {} as Use;
class Links {
  constructor(private readonly by = new Map<Use, Set<Use>>()) {}
  copy = () => new Links(new Map([...this.by].map(([use, others]) => [use, new Set(others)])));
  /** `use` is named when `other` is. */
  tie(use: Use, other: Use): void {
    if (use !== other) (this.by.get(use) ?? this.by.set(use, new Set()).get(use)!).add(other);
  }
  /** What names `use`, itself too. */
  private of(use: Use, found = new Set<Use>()): Set<Use> {
    if (!found.has(use)) { found.add(use); for (const other of this.by.get(use) ?? []) this.of(other, found); }
    return found;
  }
  has = (use: Use) => this.of(use).has(VALUE);
  /** What holds on each of `sides` holds; on one that says its row is named, whatever that row is named by does. */
  either(sides: Links[]): void {
    for (const use of new Set(sides.flatMap((side) => [...side.by.keys()]))) {
      const each = sides.map((side) => side.of(use));
      const all = [...new Set(each.flatMap((one) => [...one]))];
      for (const other of all) if (each.every((one) => one.has(other) || one.has(VALUE))) this.tie(use, other);
    }
  }
  get state(): number {
    return [...this.by.values()].reduce((sum, others) => sum + others.size, 0);
  }
}

/** What one side of a comparison is made of. */
type Side = { columns: { use: Use | undefined; column: string }[]; value: boolean; queries: Word[][] };
const NO_COLUMN = new Set(["and", "or", "not", "is", "null", "true", "false", "any", "all", "some", "array", "when", "then", "else", "case", "like", "collate", "interval", "distinct", "row"]);
function sideOf(scope: Scope, words: Word[], side: Side = { columns: [], value: false, queries: [] }): Side {
  for (const [i, word] of words.entries()) {
    if (isQuery(word)) side.queries.push(word);
    else if (Array.isArray(word)) {
      if (word[0] !== "case") sideOf(scope, word, side);
      else for (const [j, part] of word.entries()) if (word[j - 1] === "then" || word[j - 1] === "else") sideOf(scope, [part], side);
    } else if (word === "${}" || word === "''" || /^\$\d/.test(word)) side.value = true;
    else if (/^[a-z_][\w.]*$/.test(word) && !Array.isArray(words[i + 1]) && !NO_COLUMN.has(word)) {
      const [first, second] = word.split(".") as [string, string?];
      side.columns.push({ use: second === undefined ? alone(scope) : called(scope, first), column: second ?? first });
    }
  }
  return side;
}
/** A column without its table's name is of the one table there is. */
const alone = (scope: Scope): Use | undefined => (scope.uses.length === 1 ? scope.uses[0] : undefined);
function called(scope: Scope, alias: string): Use | undefined {
  for (let one: Scope | undefined = scope; one; one = one.around) {
    const use = one.uses.find((each) => each.alias === alias);
    if (use) return use;
  }
  return undefined;
}

/** Ties what `a` and `b`, said to be the same, are of. */
function same(scope: Scope, links: Links, a: Word[], b: Word[]): void {
  const [many, other] = [a, b].map((words) => (words.length === 1 && Array.isArray(words[0]) && words[0].includes(",") && !isQuery(words[0]) ? split(words[0] as Word[], ",") : undefined));
  if (many && other && many.length === other.length) return many.forEach((one, i) => same(scope, links, one, other[i]!));
  const [left, right] = [sideOf(scope, a), sideOf(scope, b)];
  for (const [here, there] of [[left, right], [right, left]] as const) {
    for (const { use, column } of here.columns) {
      if (!use || !isRow(use) || !names(use, column)) continue;
      const rows = there.columns.flatMap((one) => (one.use && isRow(one.use) ? [one.use] : []));
      for (const row of rows) links.tie(use, row);
      if (rows.length > 0) continue;
      for (const query of there.queries) tieTo(links, use, scopesOf(query, scope));
      // A value, or a row of the workspace's or of what a function gives.
      if (there.value || there.columns.some((one) => !one.use || !(one.use.from && !fromValue(one.use.from)))) links.tie(use, VALUE);
      for (const one of there.columns) if (one.use?.from) for (const at of sideOf(scope, one.use.from).columns) if (at.use && isRow(at.use)) links.tie(use, at.use);
    }
  }
}
const fromValue = (words: Word[]): boolean => words.some((word) => (Array.isArray(word) ? fromValue(word) : word === "${}" || /^\$\d/.test(word)));
/** `use` is one of what `scopes` give, and where what they give names their rows, those are of `use`. */
function tieTo(links: Links, use: Use, scopes: Scope[]): void {
  for (const one of scopes) {
    solve(one, links);
    for (const { use: row, column } of sideOf(one, one.gives).columns) if (row && isRow(row) && names(row, column)) links.tie(row, use);
  }
  const rows = scopes.map((one) => one.uses.find(isRow));
  if (rows.every((row, i) => row === undefined || given(scopes[i]!, links))) links.tie(use, VALUE);
  else if (scopes.length === 1) links.tie(use, rows[0]!);
}
/** Whether what `scope` reads is named by its own words. */
function given(scope: Scope, links: Links): boolean {
  solve(scope, links);
  return scope.uses.every((use) => !isRow(use) || scope.joined.has(use) || links.has(use));
}

/** Adds what `words`, a condition, says. */
function hold(scope: Scope, links: Links, words: Word[]): void {
  const sides = split(words, "or");
  if (sides.length > 1) {
    links.either(sides.map((side) => { const one = links.copy(); hold(scope, one, side); return one; }));
    return;
  }
  for (const one of split(words, "and")) {
    if (one[0] === "not") continue;
    if (one.length === 1 && Array.isArray(one[0]) && !isQuery(one[0]) && one[0][0] !== "case") hold(scope, links, one[0]);
    else if (one[0] === "exists" && isQuery(one[1])) { const inside = scopesOf(one[1], scope); if (inside.length === 1) solve(inside[0]!, links); }
    else {
      const at = one.findIndex((word) => word === "=" || word === "in");
      if (at > 0 && one[at - 1] !== "not") same(scope, links, one.slice(0, at), one.slice(at + 1));
    }
  }
}
/** Adds what the conditions of `scope` say of the rows in it. */
function solve(scope: Scope, links: Links): void {
  for (let before = -1; before !== links.state; ) {
    before = links.state;
    for (const use of scope.uses) {
      if (scope.joined.has(use)) continue;
      if (use.of?.named) links.tie(use, VALUE);
      if (use.query) tieTo(links, use, use.query);
    }
    for (const condition of scope.where) hold(scope, links, condition);
  }
}

/** The tables of `scope`, and of every query in it, whose rows nothing names. */
function look(scope: Scope, around: Links, found: Set<string>): void {
  const links = around.copy();
  solve(scope, links);
  const joined = links.copy();
  for (const use of scope.joined) { if (use.of?.named) joined.tie(use, VALUE); if (use.query) tieTo(joined, use, use.query); }
  for (const _ of scope.maybe) for (const condition of scope.maybe) hold(scope, joined, condition);
  for (const use of scope.uses) {
    const named = (scope.joined.has(use) ? joined : links).has(use);
    if (use.of) { use.of.uses++; if (!named) use.of.loose++; }
    else if (use.query) for (const one of use.query) { const inside = joined.copy(); if (named) for (const row of one.uses.slice(0, 1)) inside.tie(row, VALUE); look(one, inside, found); }
    else if (NAMES.has(use.table) && !named) found.add(use.table);
  }
  for (const condition of [...scope.where, ...scope.maybe]) findInner(scope, condition);
  for (const { scopes, query, of } of scope.inner) {
    const beside = joined.copy();
    if (of.length > 0) same(scope, beside, of, [query]);
    for (const one of scopes) look(one, beside, found);
  }
  // A query named before is named too when each use of it is.
  for (const common of [...scope.commons].reverse()) {
    for (const one of common.scopes) {
      const inside = new Links();
      if (common.uses > 0 && common.loose === 0) for (const row of one.uses.slice(0, 1)) inside.tie(row, VALUE);
      look(one, inside, found);
    }
  }
}

/**
 * The tables of `text` whose rows are each a bot's and of which it doesn't say the bot; empty when it does of all.
 * `${}` and `$1` stand for a value. What an `insert` writes names its bot by being written.
 */
export function unnamed(text: string): string[] {
  const found = new Set<string>();
  for (const scope of scopesOf(read(plain(text)))) look(scope, new Links(), found);
  return [...found];
}
