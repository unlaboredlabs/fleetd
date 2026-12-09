import { describe, expect, it } from "vitest";
import { filterMentionables, insertMention } from "./mentionPicker";
import { splitMentionsInText } from "./mentionRuns";
import {
  backspaceMention,
  mentionToken,
  reconcileMentions,
  segmentsOf,
  uniqueTargets,
  type DraftMention,
  type MentionTarget,
} from "./mentions";

const SHOP: MentionTarget = { kind: "bot", machineId: "devbox", projectId: "p_shop", name: "Shop" };
const MOBILE: MentionTarget = { kind: "bot", machineId: "devbox", projectId: "p_mobile", name: "Mobile App" };
const PRIYA: MentionTarget = { kind: "person", personId: "P1", name: "Priya Nair" };
const SAM: MentionTarget = { kind: "person", personId: "P2", name: "Sam" };
const SAM_ORTIZ: MentionTarget = { kind: "person", personId: "P3", name: "Sam Ortiz" };

describe("mentionToken", () => {
  it("opens on @ at start, after whitespace, or after opening punctuation, never inside words or emails", () => {
    expect(mentionToken("@", 1)).toEqual({ start: 0, query: "" });
    expect(mentionToken("hey @pri", 8)).toEqual({ start: 4, query: "pri" });
    expect(mentionToken("check (@sh", 10)).toEqual({ start: 7, query: "sh" });
    expect(mentionToken("alice@example.com", 10)).toBeNull();
    expect(mentionToken("foo_@bar", 8)).toBeNull();
    expect(mentionToken("line1\n@sh", 9)).toEqual({ start: 6, query: "sh" });
    expect(mentionToken("@a\nb", 4)).toBeNull();
  });

  it("ignores already-chosen mention spans and opens on a later @", () => {
    const chosen: DraftMention[] = [{ start: 4, end: 14, target: SAM_ORTIZ }];
    expect(mentionToken("hey @Sam Ortiz", 14, chosen)).toBeNull();
    expect(mentionToken("hey @Sam Ortiz please look", 26, chosen)).toBeNull();
    expect(mentionToken("hey @Sam Ortiz and @sh", 22, chosen)).toEqual({ start: 19, query: "sh" });
  });
});

describe("filterMentionables", () => {
  it("lists bots before people and ranks prefix > word-prefix > substring > alphabetical", () => {
    const all = [SAM_ORTIZ, PRIYA, MOBILE, SHOP];
    expect(filterMentionables("", all)).toEqual([MOBILE, SHOP, PRIYA, SAM_ORTIZ]);
    // Word-boundary prefix match ("app" -> Mobile App, "nair" -> Priya Nair).
    expect(filterMentionables("app", all)).toEqual([MOBILE]);
    expect(filterMentionables("nair", all)).toEqual([PRIYA]);
    // Multi-word full name query.
    expect(filterMentionables("sam o", all)).toEqual([SAM_ORTIZ]);
    // Prefix beats substring within the same group.
    const extra: MentionTarget = { kind: "bot", machineId: "devbox", projectId: "p_ashop", name: "Ashop" };
    expect(filterMentionables("sh", [extra, SHOP])).toEqual([SHOP, extra]);
  });
});

describe("insertMention, reconcileMentions, and backspaceMention", () => {
  it("inserts @Name with a trailing space, avoids double spaces, and shifts later spans", () => {
    const first = insertMention("ping @sh and check", 8, 5, SHOP, []);
    expect(first.text).toBe("ping @Shop and check");
    expect(first.caret).toBe(11);
    expect(first.mentions).toEqual([{ start: 5, end: 10, target: SHOP }]);

    // Insert a second mention before the first one: the first shifts cleanly.
    const second = insertMention(`@pr ${first.text}`, 3, 0, PRIYA, [{ start: 9, end: 14, target: SHOP }]);
    expect(second.text).toBe("@Priya Nair ping @Shop and check");
    expect(second.mentions).toEqual([
      { start: 0, end: 11, target: PRIYA },
      { start: 17, end: 22, target: SHOP },
    ]);
    expect(uniqueTargets(second.mentions)).toEqual([PRIYA, SHOP]);
  });

  it("preserves mentions across surrounding edits and drops ones whose text or word boundary breaks", () => {
    const base = insertMention("ask @sh please", 7, 4, SHOP, []);
    // Typing before and then typing after preserves the span.
    const before = reconcileMentions(base.text, "Quickly ask @Shop please", base.mentions);
    expect(before).toEqual([{ start: 12, end: 17, target: SHOP }]);
    const after = reconcileMentions("Quickly ask @Shop please", "Quickly ask @Shop please!", before);
    expect(after).toEqual([{ start: 12, end: 17, target: SHOP }]);

    // Punctuation directly after the mention still keeps it valid.
    const punct = reconcileMentions("ask @Shop please", "ask @Shop, please", base.mentions);
    expect(punct).toEqual([{ start: 4, end: 9, target: SHOP }]);

    // Extending the word immediately after breaks the mention.
    expect(reconcileMentions("ask @Shop please", "ask @Shoppers please", base.mentions)).toEqual([]);

    // Editing inside the mention drops it.
    expect(reconcileMentions("ask @Shop please", "ask @Sho please", base.mentions)).toEqual([]);

    // Deleting a chosen mention does not latch onto a separate plain-text @Shop later in the draft.
    const dup: DraftMention[] = [{ start: 0, end: 5, target: SHOP }];
    expect(reconcileMentions("@Shop and @Shop", " and @Shop", dup)).toEqual([]);
  });

  it("deletes an entire mention chip atomically on Backspace at its end and shifts later chips", () => {
    const m1: DraftMention = { start: 0, end: 5, target: SHOP };
    const m2: DraftMention = { start: 10, end: 21, target: PRIYA };
    const text = "@Shop and @Priya Nair check";
    // Caret right after `@Shop` (index 5) removes `@Shop` and shifts `@Priya Nair`.
    const res = backspaceMention(text, 5, 5, [m1, m2]);
    expect(res).toEqual({
      text: " and @Priya Nair check",
      caret: 0,
      mentions: [{ start: 5, end: 16, target: PRIYA }],
    });
    // Non-collapsed selection or caret away from a chip does nothing.
    expect(backspaceMention(text, 4, 6, [m1, m2])).toBeNull();
    expect(backspaceMention(text, 7, 7, [m1, m2])).toBeNull();
  });

  it("splits draft text into text and mention segments", () => {
    const m: DraftMention = { start: 4, end: 9, target: SHOP };
    expect(segmentsOf("hey @Shop!", [m])).toEqual([
      { kind: "text", text: "hey " },
      { kind: "mention", text: "@Shop", mention: m },
      { kind: "text", text: "!" },
    ]);
  });
});

describe("splitMentionsInText", () => {
  it("highlights only structured mentions, prefers longer names, and ignores plain @text or word substrings", () => {
    const runs = splitMentionsInText("Hey @Sam Ortiz and @Sam, check @Shoppers and @Shop and @nobody.", [SAM, SAM_ORTIZ, SHOP]);
    expect(runs).toEqual([
      "Hey ",
      { mention: SAM_ORTIZ, text: "@Sam Ortiz" },
      " and ",
      { mention: SAM, text: "@Sam" },
      ", check @Shoppers and ",
      { mention: SHOP, text: "@Shop" },
      " and @nobody.",
    ]);
  });
});
