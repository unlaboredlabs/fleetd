// The chats' search index gets a one-letter prefix index (src/hub/store/migrations/<ts>_chat_find_one_letter.sql):
// the table is made again with the rows it had, and how far it was filled stays.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { MIGRATIONS } from "../src/gen/migrations.ts";
import { migrate } from "../src/hub/store/migrations.ts";

const AT = MIGRATIONS.findIndex((m) => m.name.endsWith("_chat_find_one_letter"));

test("the search index keeps its rows and fill state, now with one-letter prefixes", () => {
  expect(AT).toBeGreaterThan(0);
  const conn = new Database(":memory:", { strict: true });
  migrate(conn, MIGRATIONS.slice(0, AT));
  conn.run(`INSERT INTO chat_find (rowid, text, tags) VALUES (3, 'Deploy the devbox build', 'W3 T12'), (7, 'All green after a rebase', '')`);
  conn.run("DELETE FROM chat_find_built");
  conn.run("INSERT INTO chat_find_built (below) VALUES (5)");
  migrate(conn, MIGRATIONS.slice(0, AT + 1));

  const sql = conn.query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE name = 'chat_find'").get()!.sql;
  expect(sql).toContain("prefix = '1 2 3'");
  expect(conn.query("SELECT rowid AS n, text, tags FROM chat_find ORDER BY rowid").all()).toEqual([
    { n: 3, text: "Deploy the devbox build", tags: "W3 T12" },
    { n: 7, text: "All green after a rebase", tags: "" },
  ]);
  expect(conn.query("SELECT below FROM chat_find_built").all()).toEqual([{ below: 5 }]);
  // The index answers from its terms, not only from its stored rows, and the rows' wait table is gone.
  conn.run("INSERT INTO chat_find (chat_find) VALUES ('integrity-check')");
  const hits = (q: string) => conn.query<{ n: number }, [string]>("SELECT rowid AS n FROM chat_find WHERE chat_find MATCH ? ORDER BY rowid").all(q).map((r) => r.n);
  expect(hits('text : "a"*')).toEqual([7]);
  expect(hits('text : "d"*')).toEqual([3]);
  expect(hits('tags : "w3"')).toEqual([3]);
  expect(conn.query("SELECT name FROM sqlite_temp_master WHERE name = 'chat_find_rows'").all()).toEqual([]);
});
