// The chat store and artifacts (nudges.rs, artifacts/mod.rs).
import { expect, test } from "bun:test";
import { chat } from "../src/hub/chat/index.ts";
import { events } from "../src/hub/store/events.ts";
import { PROJECT, testHub } from "./hub-helpers.ts";

test("a message is added once per request or source, announced once, in order", () => {
  const { hub, done } = testHub();
  const c = chat(hub);
  const first = c.add(PROJECT, { author: "human", text: "hi", request: "r1" });
  expect(first.created).toBe(true);
  expect(c.add(PROJECT, { author: "human", text: "hi again", request: "r1" })).toEqual({ message: first.message, created: false });
  c.add(PROJECT, { author: "lead", text: "Ship it today?", source: "lead:t1:m1" });
  c.add(PROJECT, { author: "lead", text: "again", source: "lead:t1:m1" });
  const page = c.page(PROJECT, undefined, undefined, 10);
  expect(page.messages.map((m) => [m.seq, m.author, m.text])).toEqual([
    [1, "human", "hi"],
    [2, "lead", "Ship it today?"],
  ]);
  expect(page).toMatchObject({ moreBefore: false, moreAfter: false });
  const announced = events(hub).page(0).events.filter((e) => e.type === "chat.message");
  expect(announced.length).toBe(2);
  expect(announced[0]?.summary).toBe("You in the chat of Shop");
  expect(c.state(PROJECT, false)).toMatchObject({ needsYou: true, leadWorking: false, lastSeq: 2 });
  done();
});

