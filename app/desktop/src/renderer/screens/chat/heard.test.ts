import { describe, expect, it } from "vitest";
import type { ChatItem } from "../../src/data/chat";
import { heardWords, nextHeard } from "./heard";

const item = (id: string, author: ChatItem["author"], text: string, state: ChatItem["state"] = "sent"): ChatItem =>
  ({ id, author, kind: "message", text, at: "2026-11-28T18:00:00Z", attachments: [], state });

describe("what a screen reader hears of the chat", () => {
  it("says nothing of the history the chat opens with", () => {
    const first = nextHeard(undefined, [item("m1", "human", "hi"), item("m2", "lead", "Hello")], true);
    expect(first).toEqual({ last: "m2", words: "" });
  });

  it("says a new reply once it is written, not while it streams", () => {
    const opened = nextHeard(undefined, [item("m1", "lead", "Earlier")], true);
    const streaming = nextHeard(opened, [item("m1", "lead", "Earlier"), item("m2", "human", "go"), item("m3", "lead", "Work", "streaming")], true);
    expect(streaming.words).toBe("");
    const done = nextHeard(streaming, [item("m1", "lead", "Earlier"), item("m2", "human", "go"), item("m3", "lead", "**Done**: the PR is open.")], true);
    expect(done).toEqual({ last: "m3", words: "Lead: Done: the PR is open." });
  });

  it("stays quiet while the view is held, and after a reconnect reads it back", () => {
    const opened = nextHeard(undefined, [item("m1", "lead", "Earlier")], true);
    const held = nextHeard(opened, [item("m1", "lead", "Earlier"), item("m2", "lead", "Missed")], false);
    expect(held.words).toBe("");
    expect(nextHeard(held, [item("m1", "lead", "Earlier"), item("m2", "lead", "Missed")], true).words).toBe("");
  });

  it("ignores your own messages and the lead's older page loading above", () => {
    const opened = nextHeard(undefined, [item("m5", "lead", "Newest")], true);
    expect(nextHeard(opened, [item("m1", "lead", "Old"), item("m5", "lead", "Newest"), item("m6", "human", "thanks")], true).words).toBe("");
  });

  it("reads the start of a long reply, cut at a word", () => {
    const long = `${"word ".repeat(100)}end`;
    const heard = heardWords(long);
    expect(heard.startsWith("Lead: word word")).toBe(true);
    expect(heard.endsWith("word…")).toBe(true);
    expect(heard.length).toBeLessThan(300);
  });
});
