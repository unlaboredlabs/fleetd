// Bots with a row in every table a bot's delete clears, for the tests of that delete (./erase_tables.test.ts here, and a
// host service's own for the tables it adds): which tables there are, a row in each, and what is left of them after.
import { ERASED } from "../../src/projects/erase.ts";
import { FORGOTTEN } from "../../src/projects/store.ts";
import { asTeam, type TestDb } from "../harness.ts";

/** What a delete clears of the bot: the erase's tables and the forgetting's. */
export const CLEARED: ReadonlySet<string> = new Set<string>([...ERASED, ...FORGOTTEN, "repos"]);

/** The tables with a machine_id and a project_id. Tables only: a view kept under a table's old name is that table's rows. */
export const botTables = async (db: TestDb): Promise<string[]> =>
  (
    await db.admin<{ table_name: string }[]>`
      select c.table_name from information_schema.columns c join information_schema.tables t using (table_schema, table_name)
      where c.table_schema = 'public' and c.column_name in ('machine_id', 'project_id') and t.table_type = 'BASE TABLE'
      group by c.table_name having count(*) = 2 order by c.table_name`
  ).map((row) => row.table_name);

type Column = { column_name: string; udt_name: string; needed: boolean };
export type Bot = { teamId: string; machineId: string; projectId: string };

/** SQL a column's value is read by, in place of a value. */
const sql = (text: string) => ({ sql: text });
const of = (bot: Bot) => `team_id = '${bot.teamId}' and machine_id = '${bot.machineId}' and project_id = '${bot.projectId}'`;

/** Values a table's own rules ask for, beside what `fill` makes up for a column that must have one. */
const FIXED: Record<string, (i: number, bot: Bot) => Record<string, unknown>> = {
  vault_items: (i) => ({ kind: "env", scope: "project", env_name: "TOKEN", label: "Token", item_id: `v_${i}`, meta: "{}", sealed: Buffer.from("sealed") }),
  ai_picks: () => ({ part: "leads" }),
  project_env: () => ({ kind: "plain" }),
  // An event's bot is read from what it says; a recent one, which no upkeep takes.
  events: (_i, bot) => ({ data: JSON.stringify({ projectId: bot.projectId }), created_ms: Date.now() }),
  // Its message's row and its order's, which `chat_messages` and `workstreams` got before them (AFTER).
  chat_find_words: (_i, bot) => ({ n: sql(`(select n from chat_messages where ${of(bot)})`) }),
  time_orders: (_i, bot) => ({ workstream_id: sql(`(select 'W' || n from workstreams where ${of(bot)})`) }),
};

/** The tables filled after the others: a row of theirs names another's. */
const AFTER = ["chat_find_words", "time_orders"];

/** The tables that get no row: a row of theirs needs another table's row first (a built hour or day). */
const UNFILLED = ["time_project_days", "time_project_hours"];

/** One row of `table` for `bot`, the `i`th: each column that must have a value gets one of its type, unlike any other row's. */
async function fill(db: TestDb, table: string, bot: Bot, i: number): Promise<void> {
  const columns = await db.admin<Column[]>`
    select column_name, udt_name, (is_nullable = 'NO' and column_default is null and is_identity = 'NO' and is_generated = 'NEVER') as needed
    from information_schema.columns where table_schema = 'public' and table_name = ${table} order by ordinal_position`;
  const fixed: Record<string, unknown> = { team_id: bot.teamId, machine_id: bot.machineId, project_id: bot.projectId, ...(FIXED[table]?.(i, bot) ?? {}) };
  const made = (c: Column): unknown => {
    if (c.udt_name === "text" || c.udt_name === "varchar") return `${c.column_name}-${i}`;
    if (c.udt_name === "bool") return false;
    if (c.udt_name === "jsonb" || c.udt_name === "json") return "{}";
    if (c.udt_name === "bytea") return Buffer.from("");
    if (c.udt_name === "tsvector") return "";
    if (c.udt_name.startsWith("_")) return "{}";
    return i;
  };
  const used = columns.filter((c) => c.column_name in fixed || c.needed);
  // JSON as its text, or it is kept as one JSON string.
  const typeOf = (c: Column) => (c.udt_name.startsWith("_") ? `${c.udt_name.slice(1)}[]` : c.udt_name.startsWith("json") ? `text::${c.udt_name}` : c.udt_name);
  const values: unknown[] = [];
  const places = used.map((c) => {
    const value = c.column_name in fixed ? fixed[c.column_name] : made(c);
    if (typeof value === "object" && value !== null && "sql" in value) return (value as { sql: string }).sql;
    values.push(value);
    return `$${values.length}::${typeOf(c)}`;
  });
  // As the team, for the columns that count up from its counter.
  await asTeam<void, typeof db.admin>(db, bot.teamId, async (tx) => {
    await tx.unsafe(`insert into ${table} (${used.map((c) => `"${c.column_name}"`).join(", ")}) values (${places.join(", ")})`, values as never[]);
  });
}

/** The bot `gone` of team `a`, then three a delete of it leaves: another on its machine, its id on another machine and another team's of the same ids. */
export const botsBeside = (a: string, b: string, gone: { machineId: string; projectId: string }): [Bot, ...Bot[]] => [
  { teamId: a, ...gone },
  { teamId: a, machineId: gone.machineId, projectId: "p2" },
  { teamId: a, machineId: "m2", projectId: gone.projectId },
  { teamId: b, ...gone },
];

/** A row of each bot in each of `tables` that can have one: the tables that got theirs, in the order they were filled. Fails naming each that took none. */
export async function fillAll(db: TestDb, tables: readonly string[], bots: readonly Bot[]): Promise<string[]> {
  const all = tables.filter((table) => !UNFILLED.includes(table));
  const ordered = [...all.filter((table) => !AFTER.includes(table)), ...all.filter((table) => AFTER.includes(table))];
  const unfilled: string[] = [];
  for (const table of ordered) {
    try {
      for (const [i, bot] of bots.entries()) await fill(db, table, bot, i + 1);
    } catch (e) {
      unfilled.push(`${table}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (unfilled.length > 0) throw new Error(`no row put in ${unfilled.join("; ")}`);
  return ordered;
}

/** What is wrong once the first of `bots` is deleted: a row of its left in one of `tables`, or one of another's gone. */
export async function wrongAfter(db: TestDb, tables: readonly string[], bots: readonly Bot[]): Promise<string[]> {
  const wrong: string[] = [];
  for (const table of tables) {
    for (const [i, bot] of bots.entries()) {
      const [row] = await db.admin.unsafe<{ n: number }[]>(`select count(*)::int as n from ${table} where ${of(bot)}`);
      const want = i === 0 ? 0 : 1;
      if (row?.n !== want) wrong.push(`${table} of bot ${i + 1}: ${row?.n}, not ${want}`);
    }
  }
  return wrong;
}
