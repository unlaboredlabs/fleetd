import { describe, expect, it } from "vitest";
import type { ChatItem } from "../../src/data/chat";
import type { ChatMessage } from "../../src/data/chat-contract";
import { shortClock } from "./format";
import { authorLabel, chatRows, heldLabel, type Row } from "./model";

const at = (d: number, h: number, m = 0) => new Date(Date.UTC(2026, 9, d, h, m)).toISOString();
const NOW = Date.parse(at(19, 18));
const item = (id: string, author: ChatItem["author"], time: string, over: Partial<ChatItem> = {}): ChatItem => ({
  id,
  author,
  kind: "message",
  text: `text ${id}`,
  at: time,
  attachments: [],
  state: "sent",
  ...over,
});
const rows = (items: ChatItem[], over: Partial<Parameters<typeof chatRows>[0]> = {}) =>
  chatRows({ items, hasOlder: false, loadingOlder: false, nowMs: NOW, timeZone: "UTC", ...over });

describe("the chat's rows", () => {
  it.each(["separate messages", "one message"])("marks only the addressed one of two identical asks in %s answered", (placement) => {
    const block = { v: 1, kind: "ask" as const, question: "Which?", options: ["Red", "Blue"] };
    const ask = (id: string, count: number) => {
      const size = block.question.length;
      const parts = Array.from({ length: count }, (_, index) => ({ start: index * size, end: (index + 1) * size, block }));
      return item(id, "lead", at(19, 9), { text: block.question.repeat(count), message: { messageId: id, parts } as ChatMessage });
    };
    const separate = placement === "separate messages";
    const asks = separate ? [ask("a", 1), ask("b", 1)] : [ask("b", 2)];
    const replyTo = { messageId: "b", part: separate ? 0 : 1 };
    const untargeted = rows([...asks, item("c", "human", at(19, 10), { text: "Red" })]);
    expect(untargeted.flatMap((row) => row.kind === "message" ? Object.values(row.answered ?? {}) : [])).toEqual(["Answered", "Answered"]);
    for (const reply of [{ replyTo }, { message: { replyTo } as ChatMessage }]) {
      const result = rows([...asks, item("c", "human", at(19, 10), { text: "Red", ...reply })]);
      const answered = result.flatMap((row) => row.kind === "message" && row.answered ? [[row.item.id, row.answered]] : []);
      expect(answered).toEqual([["b", { [replyTo.part]: "You answered: Red" }]]);
    }
  });

  it("never show a held chat as current: offline, or connected before it is read again", () => {
    expect(rows([], { hasOlder: true, held: true, offline: true })[0]).toMatchObject({ state: "held" });
    // Connected, not read yet (or the read failed): never "once you're connected" while connected.
    expect(rows([], { hasOlder: true, held: true, offline: false })[0]).toMatchObject({ state: "reread" });
    expect(heldLabel(true, "as of 09:02")).toBe("Offline, as of 09:02");
    expect(heldLabel(false, "as of 09:02")).toBe("Last known, as of 09:02");
    expect(heldLabel(false, undefined)).toBe("Last known");
  });

  it("name another person in a chat the team shares, and keep yours as You", () => {
    const by = (personId: string, name: string) =>
      ({ messageId: "m", projectRef: { machineId: "devbox", projectId: "app" }, seq: 1, author: "human", text: "", createdAt: at(19, 9), state: "final", person: { personId, name } }) as ChatMessage;
    const items = [
      item("a", "human", at(19, 9), { message: by("P1", "Sam Ortiz") }),
      item("b", "human", at(19, 9, 1), { message: by("P2", "Priya Nair") }),
      item("c", "human", at(19, 9, 2), { message: by("P2", "Priya Nair") }),
      item("d", "lead", at(19, 9, 3)),
      item("e", "human", at(19, 9, 4)),
    ];
    const shown = (r: readonly Row[]) =>
      r.flatMap((x) => (x.kind === "message" ? [`${x.item.id}:${x.head ? (x.by ?? authorLabel(x.item)) : "-"}:${x.run ? "run" : "-"}`] : []));
    // Sam is this app's person: theirs have no header; Priya's start a run under her name; one without a person is yours.
    expect(shown(rows(items, { me: "P1" }))).toEqual(["a:-:run", "b:Priya Nair:run", "c:-:-", "d:Lead:run", "e:-:run"]);
    expect(authorLabel(items[1] as ChatItem, "P1")).toBe("Priya Nair");
    expect(authorLabel(items[0] as ChatItem, "P1")).toBe("You");
    // A hub from before people, or before hub_info answers: every human message is yours, as before.
    expect(shown(rows(items))).toEqual(["a:-:run", "b:-:-", "c:-:-", "d:Lead:run", "e:-:run"]);
    expect(authorLabel(items[1] as ChatItem)).toBe("You");
  });

  it("mark where you stopped reading, at the first message from someone else since", () => {
    const seq = (id: string, author: ChatItem["author"], n: number, m = n, over: Partial<ChatItem> = {}) =>
      item(id, author, at(19, 9, m), { ...over, message: { seq: n } as ChatItem["message"] });
    const items = [seq("a", "lead", 1), seq("b", "human", 2), seq("c", "human", 3), seq("d", "system", 4, 4, { kind: "event" }), seq("e", "lead", 5)];
    const kinds = (r: readonly Row[]) => r.flatMap((x) => (x.kind === "new" ? ["new"] : "item" in x ? [x.item.id] : []));
    // Your own messages since aren't news; the event after them is.
    expect(kinds(rows(items, { seenSeq: 1 }))).toEqual(["a", "b", "c", "new", "d", "e"]);
    expect(kinds(rows(items, { seenSeq: 4 }))).toEqual(["a", "b", "c", "d", "new", "e"]);
    // The first new message shows who wrote it, even in a run.
    const run = [seq("x", "lead", 1), seq("y", "lead", 2)];
    expect(rows(run, { seenSeq: 1 }).find((x) => x.kind === "message" && x.item.id === "y")).toMatchObject({ head: true });
    expect(rows(run).find((x) => x.kind === "message" && x.item.id === "y")).toMatchObject({ head: false });
    expect(kinds(rows(items, {})).includes("new")).toBe(false);
    // The pages loaded don't reach back to what you saw: no divider until they do.
    expect(kinds(rows(items.slice(2), { seenSeq: 1, hasOlder: true })).includes("new")).toBe(false);
    expect(kinds(rows(items.slice(1), { seenSeq: 1, hasOlder: false }))).toEqual(["b", "c", "new", "d", "e"]);
  });

  it("place a row whose time doesn't parse under today, rather than throwing", () => {
    // Intl throws a RangeError on an invalid date; a reply streaming ahead of its message once had "".
    const r = rows([item("a", "lead", at(18, 9)), item("s", "lead", "", { state: "streaming" })]);
    expect(r.map((x) => (x.kind === "day" ? `day:${x.label}` : x.kind === "message" ? `message:${x.item.id}` : x.kind))).toEqual([
      "top",
      `day:Yesterday ${shortClock(at(18, 9), "UTC")}`,
      "message:a",
      // No time to say: the day alone.
      "day:Today",
      "message:s",
    ]);
  });

  it("say the day and time once, over a day's first message and over one after a long pause, never per message", () => {
    const r = rows([item("a", "lead", at(18, 16)), item("b", "human", at(19, 9)), item("c", "lead", at(19, 9, 2)), item("d", "human", at(19, 11, 30)), item("e", "lead", at(19, 11, 31))]);
    const clock = (d: number, h: number, m = 0) => shortClock(at(d, h, m), "UTC");
    expect(r.flatMap((x) => (x.kind === "day" || x.kind === "time" ? [`${x.kind}:${x.label}`] : x.kind === "message" ? [x.item.id] : []))).toEqual([
      `day:Yesterday ${clock(18, 16)}`,
      "a",
      `day:Today ${clock(19, 9)}`,
      "b",
      "c",
      `time:Today ${clock(19, 11, 30)}`,
      "d",
      "e",
    ]);
  });

  it("groups by sender identity, keeping each visiting reply's own source", () => {
    const person = (id: string, personId: string) =>
      item(id, "human", at(19, 9), { message: { person: { personId, name: "Sam" } } as ChatMessage });
    const visit = (messageId: string, projectId: string, title: string) =>
      item(messageId, "agent", at(19, 9), { message: { mentionFrom: { machineId: "devbox", projectId, title, messageId } } as ChatMessage });
    const thread = rows([person("a", "one"), person("b", "two"), visit("c", "app", "Sam"), visit("d", "app", "Shop"), visit("e", "other", "Shop")], { me: "me" });
    expect(thread.flatMap((row) => row.kind === "message" ? [[row.head, row.direct?.messageId]] : [])).toEqual([
      [true, undefined], [true, undefined], [true, "c"], [false, "d"], [true, "e"],
    ]);
  });

  it("group another bot's texts, and an agent's messages, as any run: one label over the run, a new one for whoever writes next", () => {
    const from = (by: string, to?: string) => ({ by, lead: { handle: "N1", ...(to === undefined ? {} : { to }) } }) as unknown as ChatItem["message"];
    const items = [
      item("a", "agent", at(19, 9), { message: from("Shop") }),
      item("b", "agent", at(19, 9, 1), { message: from("Shop") }),
      item("c", "lead", at(19, 9, 2)),
      item("d", "agent", at(19, 9, 3), { message: from("Ours", "Shop") }),
      item("e", "agent", at(19, 9, 4), { message: { by: "sandbox-watch" } as ChatItem["message"] }),
    ];
    expect(rows(items).flatMap((x) => (x.kind === "message" ? [`${x.item.id}:${x.run ? "run" : "-"}`] : x.kind === "fold" ? ["fold"] : []))).toEqual(["a:run", "b:-", "c:run", "d:run", "e:run"]);
  });

  it("link a reply to the message its replyTo names, over an older one its quote matches too", () => {
    const named = { replyTo: { messageId: "p", part: 0 } } as unknown as ChatItem["message"];
    const r = rows([item("p", "lead", at(19, 9), { text: "same" }), item("q", "lead", at(19, 9, 1), { text: "same" }), item("b", "human", at(19, 9, 2), { text: "> same\n\nyes", message: named })]);
    expect(r.find((x) => x.kind === "message" && x.item.id === "b")).toMatchObject({ reply: { quote: "same", body: "yes", target: "p" } });
  });
});
