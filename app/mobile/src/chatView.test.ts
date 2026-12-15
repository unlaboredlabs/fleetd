import { describe, expect, it } from "vitest";
import { type ChatItem, type ChatMessage } from "./desktop";
import { answersOf, attachmentBubbles, bubbles, directReplyOf, foldPictures, isBotRelay, openAskParts, outgoing, partBubbles, sentStrip, otherPersonOf, previewOf, replyOf, replyText, senderOf, threadRows, timeLine, unmarked, withScreens, type ThreadRow } from "./chatView";

const message = (text: string, parts?: ChatMessage["parts"]): ChatMessage => ({
  messageId: "m1",
  projectRef: { machineId: "m", projectId: "p" },
  seq: 1,
  author: "lead",
  text,
  state: "final",
  createdAt: "2026-10-28T10:00:00Z",
  ...(parts === undefined ? {} : { parts }),
});


describe("replies", () => {

  it("writes a reply as the desktop app does, and reads it back", () => {
    const text = replyText("Ship it today?", "Yes, after lunch.");
    expect(text).toBe("> Ship it today?\n\nYes, after lunch.");
    expect(replyOf(text)).toEqual({ quote: "Ship it today?", body: "Yes, after lunch." });
    expect(replyOf("> just a quote")).toBeUndefined();
    expect(replyText("", "Plain")).toBe("Plain");
  });
});

describe("answersOf", () => {

  it("is none without one, or with one a newer hub sent half of", () => {
    expect(answersOf(message("Done."), 0)).toBeUndefined();
    expect(answersOf(undefined, 0)).toBeUndefined();
    expect(answersOf({ ...message("Done."), answers: { messageId: "h7", quote: " " } } as ChatMessage, 0)).toBeUndefined();
    expect(answersOf({ ...message("Done."), answers: { messageId: 7 } } as unknown as ChatMessage, 0)).toBeUndefined();
  });
});

describe("a lead's block", () => {
  const fence = (v: unknown) => `\`\`\`fleetd-block\n${JSON.stringify(v)}\n\`\`\``;
  const table = { v: 1, kind: "table", columns: ["", "Before", "After"], rows: [["Tests", "4,120", "3,870"]] };

  it("draws a table with a blank corner header as a table", () => {
    const text = fence(table);
    expect(bubbles({ text, message: message(text, [{ start: 0, end: text.length, block: table } as never]) })).toEqual([
      { kind: "table", title: undefined, columns: ["", "Before", "After"], rows: [["Tests", "4,120", "3,870"]] },
    ]);
  });

  it("shows one that broke a rule as its words, and the chip only when its JSON doesn't parse", () => {
    const text = fence({ ...table, rows: [["Tests", "4,120"]] });
    const item = { text, message: message(text, [{ start: 0, end: text.length }]), author: "lead" as const };
    expect(bubbles(item)).toEqual([{ kind: "text", text }]);
    expect(previewOf(item)).toBe("Before · After Tests · 4,120");
    const broken = '```fleetd-block\n{"v":1,\n```';
    expect(bubbles({ text: broken, message: message(broken, [{ start: 0, end: broken.length }]) })).toEqual([{ kind: "block", text: "Couldn't show this" }]);
  });
});

const said = (id: string, at: string, author: ChatItem["author"] = "lead", extra: Partial<ChatMessage> = {}): ChatItem => ({
  id,
  author,
  kind: "message",
  text: id,
  at,
  attachments: [],
  state: "sent",
  message: { ...message(id), messageId: id, author, createdAt: at, ...extra },
});

it("keeps a dismissed card labelled and only offers actions for the other unanswered ask", () => {
  const ask = { start: 0, end: 1, block: { v: 1, kind: "ask" as const, question: "Add milk?" } };
  const lead = said("a", "2026-12-07T23:58:00Z", "lead", { parts: [{ ...ask, dismissed: true }, ask] });
  expect(openAskParts([lead]).get("a")).toEqual(new Set([1]));
  expect(bubbles(lead)[0]).toMatchObject({ kind: "ask", dismissed: true });
});

it("keeps other asks actionable when a choice replies to its original part, not its visible index", () => {
  const at = "2026-12-07T23:58:00Z";
  const ask = { start: 0, end: 1, block: { v: 1, kind: "ask" as const, question: "Add milk?", options: ["Yes", "No"] } };
  const first = said("a", at, "lead", { parts: [ask] });
  const second = said("b", at, "lead", { parts: [{ start: 0, end: 0 }, ask, ask] });
  const part = partBubbles(second)[0]!.part;
  const choice = outgoing("Yes", 0, { id: second.id, part, quote: "" })!;
  expect(choice).toEqual({ text: "Yes", replyTo: { messageId: second.id, part: 1 } });
  const reply = said("c", at, "human", { text: choice.text, replyTo: choice.replyTo! });
  for (const answer of [{ ...reply, message: undefined, ...choice }, reply]) {
    const open = openAskParts([first, second, answer]);
    expect(open.get(first.id)).toEqual(new Set([0]));
    expect(open.get(second.id)).toEqual(new Set([2]));
  }
});

describe("time lines", () => {
  const utc = { timeZone: "UTC" };
  const shape = (items: readonly ChatItem[]) => threadRows(items, undefined, undefined, utc).map((r) => (r.t === "item" ? `${r.item.id}${r.first ? "*" : ""}` : r.t));

  it("go over the first message, after an hour's quiet and at a new day, never per bubble", () => {
    const items = [
      said("a", "2026-12-07T10:00:00Z", "human"),
      said("b", "2026-12-07T10:01:00Z"),
      said("c", "2026-12-07T10:50:00Z", "human"),
      said("d", "2026-12-07T11:50:00Z", "human"),
      said("e", "2026-12-08T00:10:00Z"),
    ];
    expect(shape(items)).toEqual(["time", "a*", "b*", "c*", "time", "d*", "time", "e*"]);
  });

  it("start a group afresh under them, so a burst cut by one keeps a group's gap below it", () => {
    const items = [said("a", "2026-12-07T23:58:00Z"), said("b", "2026-12-08T00:01:00Z")];
    expect(shape(items)).toEqual(["time", "a*", "time", "b*"]);
  });

  it("say today, yesterday, then the day and month, with the year only when it isn't this one", () => {
    const clock = { nowMs: Date.parse("2026-12-09T12:00:00Z"), locale: "en-US", timeZone: "UTC" };
    expect(timeLine("2026-12-09T10:27:00Z", clock)).toBe("Today 10:27 AM");
    expect(timeLine("2026-12-08T21:02:00Z", clock)).toBe("Yesterday 9:02 PM");
    expect(timeLine("2026-12-07T16:15:00Z", clock)).toBe("Mon, Dec 7 4:15 PM");
    expect(timeLine("2025-12-07T16:15:00Z", clock)).toBe("Sun, Dec 7, 2025 4:15 PM");
  });
});

describe("senderOf", () => {
  it("names another bot's lead, this lead's text to one, and an agent; never the chat's own lead or the person", () => {
    const at = "2026-12-07T10:00:00Z";
    const handle = { kind: "project_message" } as unknown as NonNullable<ChatMessage["lead"]>["handle"];
    expect(senderOf(said("a", at, "agent", { by: "storefront", lead: { handle } }))).toEqual({ way: "from", name: "storefront" });
    expect(senderOf(said("b", at, "agent", { by: "inventory", lead: { handle, to: "storefront" } }))).toEqual({ way: "to", name: "storefront" });
    expect(senderOf(said("c", at, "agent", { by: "Email" }))).toEqual({ way: "from", name: "Email" });
    expect(senderOf(said("d", at, "agent"))).toEqual({ way: "from", name: "an agent" });
    expect(senderOf(said("e", at, "lead"))).toBeUndefined();
    expect(senderOf(said("f", at, "human"))).toBeUndefined();
    expect(otherPersonOf(said("g", at, "human", { person: { personId: "pr_ada", name: "Ada" } }), "pr_sam")).toEqual({ personId: "pr_ada", name: "Ada" });
    expect(otherPersonOf(said("h", at, "human", { person: { personId: "pr_sam", name: "Sam" } }), "pr_sam")).toBeUndefined();
  });

  it("places another teammate's messages on the left and keeps yours on the right", () => {
    const at = "2026-12-07T10:00:00Z";
    const rows = threadRows(
      [
        said("a", at, "human", { person: { personId: "pr_sam", name: "Sam" } }),
        said("b", at, "human", { person: { personId: "pr_ada", name: "Ada" } }),
      ],
      undefined,
      undefined,
      { timeZone: "UTC" },
      "pr_sam",
    ).filter((r) => r.t === "item");
    expect(rows.map((r) => [r.item.id, r.side])).toEqual([
      ["a", "me"],
      ["b", "them"],
    ]);
  });
});

describe("sender headers", () => {
  const handle = "N1" as unknown as NonNullable<ChatMessage["lead"]>["handle"];
  const heads = (items: readonly ChatItem[], me?: string) =>
    threadRows(items, undefined, undefined, { timeZone: "UTC" }, me).flatMap((r) => (r.t === "item" ? [`${r.item.id}${r.head === true ? "^" : ""}`] : []));

  it("go over an incoming group where its sender changes, by identity, never by display name or a time line", () => {
    const ada = { personId: "pr_ada", name: "Sam" };
    const sam = { personId: "pr_sam", name: "Sam" };
    expect(
      heads(
        [
          said("a", "2026-12-07T10:00:00Z", "human", { person: sam }),
          said("b", "2026-12-07T10:01:00Z"),
          said("c", "2026-12-07T10:02:00Z"),
          said("d", "2026-12-07T12:00:00Z"),
          said("e", "2026-12-07T12:01:00Z", "human", { person: ada }),
          said("f", "2026-12-07T12:02:00Z", "agent", { by: "Sam" }),
          said("g", "2026-12-07T12:03:00Z", "agent", { by: "Sam" }),
          said("h", "2026-12-07T12:04:00Z", "agent", { by: "deploy" }),
          said("i", "2026-12-07T12:05:00Z", "human", { person: sam }),
          said("j", "2026-12-07T12:06:00Z"),
        ],
        "pr_sam",
      ),
    ).toEqual(["a", "b^", "c", "d", "e^", "f^", "g", "h^", "i", "j^"]);
  });

  it("group direct replies by visiting bot, never over bot-to-bot texts or your own", () => {
    const direct = (id: string, projectId = "tern", machineId = "m") => said(id, "2026-12-07T10:00:00Z", "agent", { by: "Tern", mentionFrom: { machineId, projectId, title: "Tern", messageId: id } });
    expect(
      heads([
        direct("a"),
        direct("b"),
        direct("namesake", "other"),
        direct("elsewhere", "other", "another"),
        said("c", "2026-12-07T10:01:00Z", "agent", { by: "Tern", lead: { handle } }),
        said("d", "2026-12-07T10:02:00Z", "agent", { by: "lead", lead: { handle, to: "Tern" } }),
        said("e", "2026-12-07T10:03:00Z"),
        said("f", "2026-12-07T10:04:00Z", "human"),
      ]),
    ).toEqual(["a^", "b", "namesake^", "elsewhere^", "c", "d", "e^", "f"]);
    expect(heads([direct("b")])).toEqual(["b^"]);
  });
});

describe("bot relays", () => {
  const at = "2026-12-07T10:00:00Z";
  const handle = "N1" as unknown as NonNullable<ChatMessage["lead"]>["handle"];

  it("identifies only the visiting bot's mirrored reply, not the forwarded human message or either relay direction", () => {
    const mentionFrom = { machineId: "m", projectId: "tern", title: "Tern", messageId: "source" };
    const mirror = said("reply", at, "agent", { by: "Tern", mentionFrom });
    expect(directReplyOf(mirror)).toEqual(mentionFrom);
    expect(isBotRelay(mirror)).toBe(false);
    expect(directReplyOf(said("copy", at, "human", { mentionFrom }))).toBeUndefined();
    expect(directReplyOf(said("own", at, "lead", { mentionFrom }))).toBeUndefined();
    expect(directReplyOf(said("integration", at, "agent", { by: "Tern" }))).toBeUndefined();
    for (const lead of [{ handle }, { handle, to: "Tern" }]) {
      const relay = said("relay", at, "agent", { by: "Tern", lead, mentionFrom });
      expect(isBotRelay(relay)).toBe(true);
      expect(directReplyOf(relay)).toBeUndefined();
    }
  });

  it("keeps each direct reply's own link when names collide or history starts in the middle", () => {
    const direct = (id: string, projectId = "tern") => said(id, at, "agent", { by: "Tern", mentionFrom: { machineId: "m", projectId, title: "Tern", messageId: id } });
    const items = [
      said("integration", at, "agent", { by: "Tern" }),
      direct("first"),
      direct("next"),
      direct("other", "namesake"),
      said("ordinary", at, "agent", { by: "Tern" }),
      said("relay", at, "agent", { by: "Tern", lead: { handle } }),
      direct("last"),
    ];
    const starts = (page: ChatItem[]) => threadRows(page).flatMap((row) => row.t === "item" && row.first ? [row.id] : []);
    expect(starts(items)).toEqual(items.map((item) => item.id));
    expect(starts(items.slice(2))).toEqual(items.slice(2).map((item) => item.id));
  });

  it("identifies lead-to-lead texts and excludes non-lead agents, the own lead and the person", () => {
    expect(isBotRelay(said("a", at, "agent", { by: "inventory", lead: { handle } }))).toBe(true);
    expect(isBotRelay(said("b", at, "agent", { by: "storefront", lead: { handle, to: "inventory" } }))).toBe(true);
    expect(isBotRelay(said("c", at, "agent", { by: "Email" }))).toBe(false);
    expect(isBotRelay(said("d", at, "lead"))).toBe(false);
    expect(isBotRelay(said("e", at, "human"))).toBe(false);
  });

  it("marks consecutive relays as afterRelay", () => {
    const rows = threadRows([
      said("a", "2026-12-07T10:00:00Z", "agent", { by: "inventory", lead: { handle, to: "storefront" } }),
      said("b", "2026-12-07T10:01:00Z", "agent", { by: "storefront", lead: { handle } }),
      said("c", "2026-12-07T10:02:00Z", "lead"),
    ]);
    const items = rows.filter((r) => r.t === "item");
    expect(items.map((r) => r.afterRelay === true)).toEqual([false, true, false]);
  });

  it("shows texts back to back with the same bot, sent or received, as one run; anything between breaks it", () => {
    const from = (id: string, bot: string, m: number) => said(id, `2026-12-07T10:0${String(m)}:00Z`, "agent", { by: bot, lead: { handle } });
    const to = (id: string, bot: string, m: number) => said(id, `2026-12-07T10:0${String(m)}:00Z`, "agent", { by: "lead", lead: { handle, to: bot } });
    const rows = threadRows([
      from("a", "Engineering", 0),
      to("b", "Engineering", 1),
      to("c", "Engineering", 2),
      to("d", "Design", 3),
      from("e", "Engineering", 4),
      said("f", "2026-12-07T10:05:00Z", "lead"),
      from("g", "Engineering", 6),
      from("h", "Engineering", 7),
    ]);
    const runs = (list: readonly ThreadRow[]) =>
      list.flatMap((r) => (r.t === "item" ? [`${r.item.id}${r.relays === undefined ? "" : `:${r.relays.key}${r.relays.head ? "*" : ""}`}`] : r.t === "screen" ? [r.id] : []));
    expect(runs(rows)).toEqual(["a:a*", "b:a", "c:a", "d", "e", "f", "g:g*", "h:g"]);
    // A screen card landing between two of them breaks their run too.
    expect(runs(withScreens(rows, [{ id: "S", at: "2026-12-07T10:06:30Z" }], false))).toEqual(["a:a*", "b:a", "c:a", "d", "e", "f", "g", "screen:S", "h"]);
  });
});

describe("Several pictures in a message", () => {
  const image = (n: number) => ({ kind: "image" as const, attachmentId: `a${String(n)}`, name: `shot-${String(n)}.png` });

  it("fold into one strip where two or more run together, a quote over one ending the run", () => {
    const text = { kind: "text" as const, text: "Here:" };
    const items = [text, image(1), image(2), image(3), image(4), text, image(5)];
    const folded = foldPictures(items, (b) => b, (b) => b === items[4]);
    expect(folded.map((f) => [f.n, f.strip?.map((p) => p.attachmentId)])).toEqual([
      [0, undefined],
      [1, ["a1", "a2", "a3"]],
      [4, undefined],
      [5, undefined],
      [6, undefined],
    ]);
  });

  it("sent with a message fold only when two or more are pictures, the other files apart", () => {
    const file = { attachmentId: "f", name: "tests.log", mime: "text/plain", bytes: 1 };
    const pic = (n: number) => ({ attachmentId: `a${String(n)}`, name: `shot-${String(n)}.png`, mime: "image/png", bytes: 1 });
    expect(sentStrip(attachmentBubbles({ attachments: [pic(1), file] }))).toBeUndefined();
    expect(sentStrip(attachmentBubbles({ attachments: [pic(1), file, pic(2)] }))?.map((p) => p.attachmentId)).toEqual(["a1", "a2"]);
  });
});

describe("unmarked", () => {
  it("hides every id that opens a streamed paragraph, and keeps one later in the words", () => {
    expect(unmarked("[m1] [m2] Both fixed.\n\n[m3],[m4] Done. See [m5].")).toBe("Both fixed.\n\nDone. See [m5].");
  });
});
