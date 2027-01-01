// Adding a column must not change the result type of a prepared statement in a running engine.
// Postgres rejects that statement on its next use, so each query names its columns.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";

/** `select *`, `select distinct *`, `select t.*`, `, t.*` in a select list, `returning *` and `returning t.*`. */
const STAR = /\b(?:select(?:\s+distinct)?|returning)\s+(?:[A-Za-z_]\w*\.)?\*|,\s*[A-Za-z_]\w*\.\*/gi;

test("no query in src/ returns * of a table: each names its columns", () => {
  const found: string[] = [];
  for (const file of new Glob("src/**/*.ts").scanSync(join(import.meta.dir, ".."))) {
    const text = readFileSync(join(import.meta.dir, "..", file), "utf8");
    for (const m of text.matchAll(STAR)) found.push(`${file}:${text.slice(0, m.index).split("\n").length}: ${m[0]}`);
  }
  expect(found).toEqual([]);
});
