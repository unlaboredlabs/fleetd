// What SQLite keeps in a text and Postgres refuses (src/transfer/import.ts `textFor`): a NUL, and in JSON the escape of
// half a character, as a hub's text cut inside an emoji leaves one. One such row must not stop a whole import.
import { afterAll, expect, test } from "bun:test";
import { SQL } from "bun";
import { textFor } from "../../src/transfer/import.ts";

const sql = new SQL(process.env.TEST_DATABASE_URL as string, { max: 1 });
afterAll(() => sql.close());

/** `text` after a load's own way in: as text in a JSON array of rows, then cast. */
const kept = async (text: string) => (await sql.unsafe<{ t: string }[]>("select x.d::jsonb::text as t from jsonb_to_recordset($1::jsonb) as x(d text)", [[{ d: text }]]))[0]!.t;

test("a JSON text with half an emoji loads, its half shown as U+FFFD, and whole ones stay", async () => {
  const cut = JSON.stringify({ tail: "Done \u{1f600}".slice(0, 6), ["k\ud83d"]: "\u{1f680}" });
  expect(cut).toContain("\\ud83d");
  await expect(kept(cut)).rejects.toThrow("invalid input syntax for type json");
  const { text, nul } = textFor(cut, "jsonb");
  expect(nul).toBe(false);
  expect(JSON.parse(await kept(text))).toEqual({ tail: "Done \ufffd", "k\ufffd": "\u{1f680}" });
});

test("a NUL is taken out and said, and a text that needs nothing is loaded byte for byte", () => {
  expect(textFor('{"a": "x\\u0000y"}', "jsonb")).toEqual({ text: '{"a":"xy"}', nul: true });
  expect(textFor("x\0y", "text")).toEqual({ text: "xy", nul: true });
  for (const same of ['{"a": "\\ud83d\\ude00"}', '{"a": "\\\\ud83d and \\\\u0000"}']) expect(textFor(same, "jsonb")).toEqual({ text: same, nul: false });
});

test("keys that become the same one keep a value each, the one that needed no change its name", () => {
  const { text } = textFor(JSON.stringify({ "k\ud83d": 1, "k\ufffd": 2, "k\udc00": 3, "a\0": 4, a: 5 }), "jsonb");
  expect(JSON.parse(text)).toEqual({ "k\ufffd\ufffd": 1, "k\ufffd": 2, "k\ufffd\ufffd\ufffd": 3, "a\ufffd": 4, a: 5 });
});

test("only a NUL is said to be one: not its escape written out, beside half an emoji", () => {
  const { text, nul } = textFor(JSON.stringify({ a: "\\u0000", b: "\ud83d" }), "jsonb");
  expect({ value: JSON.parse(text), nul }).toEqual({ value: { a: "\\u0000", b: "\ufffd" }, nul: false });
  expect(textFor(JSON.stringify({ a: "\\\0", b: "\ud83d" }), "jsonb").nul).toBe(true);
});
