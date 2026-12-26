// No query in src/ gives a jsonb column the text of `JSON.stringify` as `${…}::jsonb`: the driver sends such a value
// as JSON once more, so the column holds one JSON string and no SQL reads into it. The text goes in as
// `${JSON.stringify(x)}::text::jsonb`, or the value itself as `${x}::jsonb`.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";

/** One `${…}` that ends in a `JSON.stringify(…)` and is cast straight to jsonb. */
const TWICE = /\$\{[^`$]*JSON\.stringify\([^`$]*\)\}::jsonb/g;

test("no query in src/ casts JSON.stringify's text straight to jsonb", () => {
  const found: string[] = [];
  for (const file of new Glob("src/**/*.ts").scanSync(join(import.meta.dir, ".."))) {
    const text = readFileSync(join(import.meta.dir, "..", file), "utf8");
    for (const m of text.matchAll(TWICE)) found.push(`${file}:${text.slice(0, m.index).split("\n").length}: ${m[0]}`);
  }
  expect(found).toEqual([]);
});
