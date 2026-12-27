// Two rows in every table whose rows are a bot's, one of a limited bot and one of an open one, made from the classes
// alone (../src/row_rules.ts): a table that joins them is in the test without a line for it here. A row has just what
// its rule can read, and something harmless in the columns that want something, with the tables' other checks put off:
// it says which bot a row counts as, not what the row is.
import { SQL } from "bun";
import type { RowRule } from "../src/row_rules.ts";
import type { TestDb } from "./harness.ts";

/** What each column says of the bot `bot`, whose order, agent, change and the like all have the number `n`. */
export const told = (bot: string, n: number): Record<string, unknown> => ({
  machine_id: "m1", project_id: bot, project_key: `m1/${bot}`, project: `m1/${bot}`, project_ref: `m1/${bot}`,
  bot_machine: "m1", bot_machine_id: "m1", bot_project_id: bot, from_machine_id: "m1", from_project_id: bot, to_machine_id: "m1", to_project_id: bot,
  checkout_machine_id: "m1", checkout_project_id: `${bot}-folder`,
  n, id: n, workstream_id: `W${n}`, task_id: `T${n}`, change_id: `C${n}`, order_id: `W${n}`, task_n: n, change_n: n, request_n: n, message_n: n, span_id: n,
  thread_id: `${bot}-thread`, session_id: `${bot}-session`, place_id: `${bot}-place`, automation_id: `${bot}-automation`, item_id: `${bot}-item`, name: `${bot}-name`,
  repo: `acme/${bot}`, repo_key: `github.com/acme/${bot}`, pr_key: `github.com/acme/${bot}/pull/${n}`,
  at: `hosted/b/${bot}/notes.md`,
});

type Column = { table: string; column: string; type: string; needed: boolean };
/** What a column that wants something has in row `n`: another in each, since a table's key can be of any. */
const fill = (type: string, n: number): unknown => FILL.find(([types]) => types.test(type))![1](n);
const FILL: [RegExp, (n: number) => unknown][] = [
  [/^(bigint|integer|smallint|numeric|double precision|real)$/, (n) => n],
  [/^boolean$/, () => false],
  [/^jsonb?$/, () => "{}"],
  [/^text\[\]$/, () => "{}"],
  [/^bytea$/, (n) => Buffer.from(`x${n}`)],
  [/^tsvector$/, () => "word"],
  [/^date$/, () => "2031-01-01"],
  [/^timestamp/, () => "2031-01-01T00:00:00Z"],
  [/^uuid$/, (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`],
  [/./, (n) => `x${n}`],
];

/**
 * Puts a row of `m1/<bot>` for each of `bots`, numbered from 1, in every table of `rules` that isn't the team's alone, and gives
 * those tables' names. `more` says what a table's row needs beside `told`, or instead of it.
 */
export async function fillRows(db: TestDb, team: string, rules: Record<string, RowRule>, bots: string[], more: Record<string, (bot: string, n: number) => Record<string, unknown>> = {}): Promise<string[]> {
  const tables = Object.keys(rules).filter((name) => rules[name]!.class !== "team");
  const sql = new SQL({ url: db.adminUrl, max: 1 });
  try {
    const columns = await sql<Column[]>`
      select c.relname as table, a.attname as column, format_type(a.atttypid, a.atttypmod) as type, a.attnotnull and not a.atthasdef and a.attidentity = '' as needed
      from pg_attribute a join pg_class c on c.oid = a.attrelid
      where c.relnamespace = 'public'::regnamespace and c.relkind = 'r' and a.attnum > 0 and not a.attisdropped and a.attgenerated = '' and a.attname <> 'team_id'`;
    const checks = await sql<{ drop: string }[]>`
      select format('ALTER TABLE %s DROP CONSTRAINT %I', conrelid::regclass, conname) as drop from pg_constraint where contype = 'c' and connamespace = 'public'::regnamespace`;
    // Neither the tables' triggers nor their references: a row stands for itself.
    await sql.unsafe(["SET session_replication_role = replica", `SET fleetd.team = '${team}'`, ...checks.map((c) => c.drop)].join(";")).simple();
    for (const table of tables) {
      for (const [i, bot] of bots.entries()) {
        const row = { ...told(bot, i + 1), ...more[table]?.(bot, i + 1) };
        const of = columns.filter((c) => c.table === table).flatMap((c): [string, string, unknown][] => {
          const value = row[c.column];
          if (value === undefined && !c.needed) return [];
          const filled = value !== undefined && (typeof value === "string") === !/int|numeric/.test(c.type) ? value : fill(c.type, i + 1);
          return [[c.column, c.type, filled]];
        });
        await sql.unsafe(
          `insert into "${table}" (team_id${of.map(([name]) => `, "${name}"`).join("")}) overriding system value values ('${team}'${of.map(([, type], at) => `, $${at + 1}::${type === "bytea" ? type : `text::${type}`}`).join("")})`,
          of.map(([, type, value]) => (type === "bytea" ? value : String(value))),
        );
      }
    }
    return tables;
  } finally {
    await sql.close();
  }
}
