import { describe, expect, it } from "vitest";
import {
  adjustMentions,
  bubbleMentionsOf,
  caretAfterEdit,
  groupMentionOptions,
  insertMention,
  mentionedBotsOf,
  mentionKey,
  mentionOptionsOf,
  mentionsMe,
  mentionsSupported,
  mentionTrigger,
  removeMention,
  splitMentions,
  toMentionInputs,
  toOptimisticMentions,
  uniqueMentions,
  type BubbleMention,
  type DraftMention,
  type MentionOption,
} from "./mentions";

const shop: MentionOption = { kind: "bot", key: "bot:m1/shop", machineId: "m1", projectId: "shop", label: "Shop" };
const api: MentionOption = { kind: "bot", key: "bot:m1/api", machineId: "m1", projectId: "api", label: "API" };
const ada: MentionOption = { kind: "person", key: "person:pr_ada", personId: "pr_ada", label: "Ada Lovelace", subtitle: "ada@example.com" };
const priya: MentionOption = { kind: "person", key: "person:pr_priya", personId: "pr_priya", label: "Priya Nair", subtitle: "priya@example.com" };
const sam: MentionOption = { kind: "person", key: "person:pr_sam", personId: "pr_sam", label: "Sam", subtitle: "sam@example.com" };

describe("mentionTrigger", () => {
  it("opens on @ at start, after whitespace, or after opening punctuation, and never inside emails", () => {
    expect(mentionTrigger("@", 1)).toEqual({ start: 0, end: 1, query: "" });
    expect(mentionTrigger("Hey @sh", 7)).toEqual({ start: 4, end: 7, query: "sh" });
    expect(mentionTrigger("(@ada", 5)).toEqual({ start: 1, end: 5, query: "ada" });
    expect(mentionTrigger("email ada@example.com", 21)).toBeNull();
    expect(mentionTrigger("line1\n@ap", 9)).toEqual({ start: 6, end: 9, query: "ap" });
  });

  it("stays closed after an already-chosen mention span once the caret is past it, and opens for a second @", () => {
    const chosen: DraftMention[] = [{ kind: "person", personId: "pr_priya", label: "Priya Nair", start: 0, end: 11 }];
    expect(mentionTrigger("@Priya Nair can you check?", 26, chosen)).toBeNull();
    expect(mentionTrigger("@Priya Nair and @sh", 19, chosen)).toEqual({ start: 16, end: 19, query: "sh" });
  });
});

describe("groupMentionOptions", () => {
  const all = [sam, shop, priya, ada, api];

  it("groups bots first then people, ranking prefix → word-boundary → substring → alphabetical within each group", () => {
    const empty = groupMentionOptions("", all);
    expect(empty.bots.map((o) => o.label)).toEqual(["API", "Shop"]);
    expect(empty.people.map((o) => o.label)).toEqual(["Ada Lovelace", "Priya Nair", "Sam"]);

    const word = groupMentionOptions("nair", all);
    expect(word.bots).toEqual([]);
    expect(word.people.map((o) => o.label)).toEqual(["Priya Nair"]);

    const multi = groupMentionOptions("priya n", all);
    expect(multi.people.map((o) => o.label)).toEqual(["Priya Nair"]);

    const letterA = groupMentionOptions("a", all);
    expect(letterA.bots.map((o) => o.label)).toEqual(["API"]);
    // Ada Lovelace starts with 'a', Priya Nair and Sam contain 'a' (alphabetical tie-break).
    expect(letterA.people.map((o) => o.label)).toEqual(["Ada Lovelace", "Priya Nair", "Sam"]);
  });

  it("deduplicates by key", () => {
    expect(groupMentionOptions("", [shop, shop, ada]).all.map((o) => o.key)).toEqual(["bot:m1/shop", "person:pr_ada"]);
  });
});

describe("insertMention, adjustMentions and removeMention", () => {
  it("tracks exact spans across inserts, shifts spans on earlier edits, prunes on backspace, and cleans text on chip removal", () => {
    const t1 = mentionTrigger("Hey @sh please check", 7)!;
    const after1 = insertMention("Hey @sh please check", t1, shop, []);
    expect(after1.text).toBe("Hey @Shop please check");
    expect(after1.caret).toBe(10);
    expect(after1.mentions).toEqual([{ kind: "bot", machineId: "m1", projectId: "shop", label: "Shop", start: 4, end: 9 }]);

    // Prepending text shifts the mention span accurately.
    const shifted = adjustMentions("Hey @Shop please check", "Quickly: Hey @Shop please check", after1.mentions);
    expect(shifted).toEqual([{ kind: "bot", machineId: "m1", projectId: "shop", label: "Shop", start: 13, end: 18 }]);

    // Backspacing inside @Shop prunes the span.
    expect(adjustMentions("Hey @Shop please check", "Hey @Sho please check", after1.mentions)).toEqual([]);

    // Removing the chip cleans @Shop and extra spacing.
    const removed = removeMention(after1.text, after1.mentions, mentionKey(after1.mentions[0]!));
    expect(removed).toEqual({ text: "Hey please check", mentions: [] });
  });

  it("deduplicates repeated mentions for chips while keeping every span", () => {
    const t1 = mentionTrigger("@sh", 3)!;
    const a1 = insertMention("@sh", t1, shop, []);
    const t2 = mentionTrigger(`${a1.text}@sh`, a1.text.length + 3, a1.mentions)!;
    const a2 = insertMention(`${a1.text}@sh`, t2, shop, a1.mentions);
    expect(a2.mentions).toHaveLength(2);
    expect(uniqueMentions(a2.mentions)).toHaveLength(1);
    const removed = removeMention(a2.text, a2.mentions, "bot:m1/shop");
    expect(removed).toEqual({ text: "", mentions: [] });
  });
});

describe("caretAfterEdit", () => {
  it("tracks insertions and deletions in the middle or end of text", () => {
    expect(caretAfterEdit("Hey ", "Hey @", 4)).toBe(5);
    expect(caretAfterEdit("Hey @s ok", "Hey @sh ok", 6)).toBe(7);
    expect(caretAfterEdit("Hey @sh ok", "Hey @s ok", 7)).toBe(6);
  });
});

describe("splitMentions", () => {
  it("splits text into mention chips, matching longest names first and respecting boundaries", () => {
    const mentions: BubbleMention[] = [
      { kind: "person", label: "Ada" },
      { kind: "person", label: "Ada Lovelace", self: true },
      { kind: "bot", label: "Shop", chatKey: "m1/shop" },
    ];
    expect(splitMentions("cc @Ada Lovelace and @Shop, not foo@Shop!", mentions)).toEqual([
      { t: "text", text: "cc " },
      { t: "mention", text: "@Ada Lovelace", mention: { kind: "person", label: "Ada Lovelace", self: true } },
      { t: "text", text: " and " },
      { t: "mention", text: "@Shop", mention: { kind: "bot", label: "Shop", chatKey: "m1/shop" } },
      { t: "text", text: ", not foo@Shop!" },
    ]);
  });
});

describe("wire contract mapping", () => {
  it("maps chat_mentions output, builds deduplicated chat_send inputs, and identifies self and bot mentions", () => {
    expect(mentionsSupported({ phase: "live", hub: "http://devbox:4790", protocol: 1, features: ["chat_mentions"] })).toBe(true);
    expect(mentionsSupported({ phase: "live", hub: "http://devbox:4790", protocol: 1, features: [] })).toBe(false);

    const options = mentionOptionsOf({
      bots: [{ machineId: "m1", projectId: "shop", title: "Shop", avatarColor: "blue", avatarShape: "round" }],
      people: [{ personId: "pr_ada", name: "Ada Lovelace", avatar: "av1" }],
    });
    expect(options).toEqual([
      { kind: "bot", key: "bot:m1/shop", machineId: "m1", projectId: "shop", label: "Shop", avatarColor: "blue", avatarShape: "round" },
      { kind: "person", key: "person:pr_ada", personId: "pr_ada", label: "Ada Lovelace", avatar: "av1" },
    ]);

    const draftMentions: DraftMention[] = [
      { kind: "bot", machineId: "m1", projectId: "shop", label: "Shop", start: 0, end: 5 },
      { kind: "bot", machineId: "m1", projectId: "shop", label: "Shop", start: 10, end: 15 },
      { kind: "person", personId: "pr_ada", label: "Ada Lovelace", start: 20, end: 33 },
    ];
    expect(toMentionInputs(draftMentions)).toEqual([
      { kind: "bot", machineId: "m1", projectId: "shop" },
      { kind: "person", personId: "pr_ada" },
    ]);

    const stored = toOptimisticMentions(draftMentions);
    expect(mentionsMe(stored, "pr_ada")).toBe(true);
    expect(mentionsMe(stored, "pr_sam")).toBe(false);
    expect(mentionedBotsOf(stored)).toEqual([{ kind: "bot", machineId: "m1", projectId: "shop", title: "Shop" }]);
    expect(bubbleMentionsOf(stored, "pr_ada")).toEqual([
      { kind: "bot", label: "Shop", chatKey: "m1/shop" },
      { kind: "person", label: "Ada Lovelace", self: true },
    ]);
  });
});
