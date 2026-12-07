// The rules for a bot's files that need no disk (file_rules.ts, chat_file.ts) are the ones the node's own modules use,
// not copies of them.
import { expect, test } from "bun:test";
import * as rules from "../../src/node/sessions/file_rules.ts";

test("a resolved path is within its folder only at or under it, never beside it", () => {
  expect(rules.within("/w/bot", "/w/bot")).toBe(true);
  expect(rules.within("/w/bot", "/w/bot/a/b.png")).toBe(true);
  expect(rules.within("/w/bot", "/w/bot2/a.png")).toBe(false);
  expect(rules.within("/w/bot", "/w")).toBe(false);
  expect(rules.within("/", "/etc/hosts")).toBe(true);
});
