import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { expect, it } from "vitest";
import { chatStarters, bubbles, cardOf, isPutAway, openAskParts, openWordParts, previewOf, readingPlace, restoreOffset, returnOffset, selectThread, threadCells, threadRows, typedOffset, unmarked, visibleRowsIn, withScreens, type CellBox, type ScrollCell, type ThreadRow } from "./chatView";
import { chatItems, emptyChat, type ChatItem, type ChatMessage, type ProjectSummary } from "./desktop";
import { parseReportBlock } from "./report";

it("hides opening marks from an older hub even before a card marker finishes streaming", () => {
  const start = "  [m12], [reply:card] Can you approve?\n\n";
  expect(unmarked(start + "[reply:ca")).toBe("  Can you approve?\n\n");
  expect(unmarked(start + "[closes m1] [reply:ask] Which day?")).toBe("  Can you approve?\n\nWhich day?");
  expect(unmarked("[reply:info] Use [reply:card] here.")).toBe("Use [reply:card] here.");
});

it.each(["10:01", "10:03"])("updates the streaming reply without losing a changed ask, unread marker or screen at %s", (time) => {
  const ask: ChatMessage = {
    messageId: "ask", projectRef: { machineId: "devbox", projectId: "shop" }, seq: 1,
    author: "lead", text: "Which?", state: "final", createdAt: "2026-10-28T10:00:00Z",
    parts: [{ start: 0, end: 6, block: { v: 1, kind: "ask", question: "Which?", options: ["Yes", "No"] } }],
  };
  const reply: ChatMessage = { ...ask, messageId: "reply", seq: 2, state: "streaming", parts: [], text: "A", createdAt: "2026-10-28T10:02:00Z" };
  const screens = [{ id: "live", at: `2026-10-28T${time}:00Z` }];
  const select = selectThread(undefined, 1, "owner", screens, false);
  const check = (items: readonly ChatItem[]) => {
    const actual = select(items);
    expect(actual.newestFirst).toEqual(withScreens(threadRows(items, undefined, 1, {}, "owner"), screens, false).reverse());
    expect(actual.openAsks).toEqual(openAskParts(items));
    expect(actual.linksReports).toBe(items.some((item) => item.author !== "human" && item.text.includes("artifact:")));
    return actual;
  };
  const [question, stream] = chatItems({ ...emptyChat, messages: [ask, reply] }, []);
  const before = check([question!, stream!]);
  const longer = { ...stream!, text: "Answer" };
  const after = check([question!, longer]);
  expect(after.arrivalItems).toBe(before.arrivalItems);
  expect(after.newestFirst.at(-1)).toBe(before.newestFirst.at(-1));
  expect(before.newestFirst.find((row) => row.t === "item")).toMatchObject({ item: { text: "A" } });
  expect(after.openAsks.get("ask")).toEqual(new Set([0]));
  check([question!, { ...longer, text: "[Results](artifact:results)" }]);
  check([question!, longer]);
  check([{ ...question!, text: "artifact:earlier" }, longer]);
  check([{ ...question!, author: "human", text: "artifact:earlier" }, longer]);
  const dismissed = { ...question!, message: { ...ask, parts: [] } };
  expect(check([dismissed, longer]).openAsks.size).toBe(0);
  const final = [dismissed, { ...longer, state: "sent" as const }];
  expect(check(final).arrivalItems).toBe(final);
});

it("finds what the lead asked in its own words and still waits for, as the hub counts it", () => {
  const says = (seq: number, text: string, more: Partial<ChatMessage> = {}): ChatMessage => ({
    messageId: `m${String(seq)}`, projectRef: { machineId: "devbox", projectId: "shop" }, seq, author: "lead", text, state: "final", createdAt: `2026-12-24T10:0${String(seq)}:00Z`, ...more,
  });
  const open = (...messages: ChatMessage[]) => [...openWordParts(chatItems({ ...emptyChat, messages }, []))].flatMap(([id, parts]) => (parts.size === 0 ? [] : [[id, [...parts]]]));
  const hello = says(1, "What shall we build?");
  const text = "The draft is ready.\n\nWhich day suits you?";
  const parts = [{ start: 0, end: 19 }, { start: 21, end: text.length, reply: "ask" as const }];
  const asked = says(2, text, { parts });
  const human = (more: Partial<ChatMessage> = {}) => says(3, "Friday", { author: "human", ...more });
  expect(open(hello)).toEqual([]);
  expect(open(hello, asked)).toEqual([["m2", [1]]]);
  expect(open(hello, { ...asked, parts: [parts[0]!, { ...parts[1]!, reply: "info" }] })).toEqual([]);
  expect(open(hello, asked, human())).toEqual([]);
  expect(open(hello, asked, human({ replyTo: { messageId: "m2", part: 1 } }))).toEqual([]);
  expect(open(hello, asked, human({ replyTo: { messageId: "m1", part: 0 } }))).toEqual([["m2", [1]]]);
  // A card has its own button.
  expect(open(hello, says(2, "Which?", { parts: [{ start: 0, end: 6, block: { v: 1, kind: "ask", question: "Which?", options: ["Yes", "No"] } }] }))).toEqual([]);
});

it("shows a chart in the chat as the reports draw it, with every name, and its title in the chats list", () => {
  const chart = { v: 1, kind: "chart", title: "Emails by topic", chart: "bar", x: ["Where is my order", "Returns"], series: [{ name: "Emails", values: [67, 58] }] } as const;
  const text = "Most are about orders.\n\n[chart]";
  const [item] = chatItems({ ...emptyChat, messages: [{
    messageId: "m1", projectRef: { machineId: "devbox", projectId: "shop" }, seq: 1, author: "lead", text, state: "final", createdAt: "2026-12-24T10:00:00Z",
    parts: [{ start: 0, end: 22 }, { start: 24, end: text.length, block: { ...chart, x: [...chart.x], series: chart.series.map((s) => ({ ...s, values: [...s.values] })) } }],
  }] }, []);
  const [, card] = bubbles(item!);
  if (card?.kind !== "chart") throw new Error(`not a chart: ${JSON.stringify(card)}`);
  expect(parseReportBlock("chart", card.source)).toMatchObject({ ok: true, block: { x: chart.x, series: chart.series } });
  expect(previewOf(item!)).toBe("Most are about orders. Emails by topic");
});

it("shows an ask for a service as its Connect button until it is connected, and choices whole", () => {
  const ask = (part: object) => {
    const block = { v: 1, kind: "ask", question: "To mail your report", connect: "google" };
    const text = "ask";
    return bubbles({ text, message: { parts: [{ start: 0, end: 3, block, ...part }] } } as never)[0];
  };
  expect(ask({})).toMatchObject({ kind: "ask", connect: { connect: "google" } });
  expect(ask({ dismissed: true, connected: true })).toMatchObject({ connect: { connect: "google" }, connected: true });
  // GitHub's says which repository it is for.
  expect(ask({ block: { v: 1, kind: "ask", question: "To fix the build", connect: "github", repo: "acme/web" } })).toMatchObject({ connect: { connect: "github", repo: "acme/web" } });
  // The choices' buttons grow with their words, in the chat and on the bot's page.
  const source = (file: string) => readFileSync(path.join(import.meta.dirname, file), "utf8");
  expect(source("screens/Chat.tsx")).toMatch(/bubble\.options\.map\([^]{0,120}\bwrap\b/u);
  expect(source("screens/manage/SimpleInfo.tsx")).not.toContain("numberOfLines");
});

it("turns an empty chat back the way its list was turned, on Android sideways too", () => {
  // React Native's inverted list is turned with `scale: -1` on Android and `scaleY: -1` elsewhere: read here as it
  // is, so an update that changes it fails this.
  const turned = /verticallyInverted:\s*Platform\.OS === 'android'\s*\? \{transform: \[\{scale: -1\}\]\}\s*: \{transform: \[\{scaleY: -1\}\]\}/u;
  const list = createRequire(createRequire(import.meta.url).resolve("react-native/package.json")).resolve("@react-native/virtualized-lists/package.json");
  expect(readFileSync(path.join(path.dirname(list), "Lists/VirtualizedList.js"), "utf8")).toMatch(turned);
  const source = readFileSync(path.join(import.meta.dirname, "screens/Chat.tsx"), "utf8");
  expect(source).toMatch(/emptyThread: \{[^\n]*transform: \[Platform\.OS === "android" \? \{ scale: -1 \} : \{ scaleY: -1 \}\]/u);
});

it("asks for no words in a chat nobody can write to: no starters, no answers", () => {
  const shop = { machineId: "devbox", projectId: "shop", title: "Shop" } as ProjectSummary;
  expect(isPutAway(shop, false)).toBe(false);
  expect(isPutAway({ ...shop, archivedAt: "2026-12-25T10:00:00Z" }, false)).toBe(true);
  // Gone from the list: by someone else it stays to be read, before the list has loaded nothing is said of it.
  expect(isPutAway(undefined, true)).toBe(true);
  expect(isPutAway(undefined, false)).toBe(false);
  const source = readFileSync(path.join(import.meta.dirname, "screens/Chat.tsx"), "utf8");
  expect(source).toContain("putAway ? [] : chatStarters(project)");
  expect(source).toContain("const hello = !putAway &&");
  expect(source).toContain("!actions.closed && (canAnswer || bubble.connect) && target");
});

it("offers a coder's questions only for a bot with a remote repo out of Simple view", () => {
  const shop = { repoId: "shop", name: "shop", path: "/home/l/shop", checkout: { machineId: "devbox", projectId: "shop" }, repoKey: "github.com/acme/shop" };
  const { repoKey: _, ...folder } = shop;
  expect(chatStarters({ repos: [shop] })).toContain("What failed in CI?");
  for (const bot of [undefined, { repos: [] }, { repos: [folder] }, { repos: [shop], simpleMode: true }])
    expect(chatStarters(bot)).toEqual(["Build me a small tool I can open in the browser", "Research something and write it up for me", "Draft a launch checklist"]);
});

it("keeps a card's field and its answers between the bar and the composer while the keyboard is up", () => {
  const room = { top: 100, end: 400 };
  // Moved off the top by the keyboard and iOS both: back down, the field under the bar.
  expect(typedOffset(0, -300, { start: -60, end: 40 }, room)).toBe(160);
  // Its answers under the composer: up by what they are covered.
  expect(typedOffset(200, -300, { start: 350, end: 460 }, room)).toBe(140);
  // In view already, or as far as the thread goes.
  expect(typedOffset(200, -300, { start: 250, end: 390 }, room)).toBeUndefined();
  expect(typedOffset(-300, -300, { start: 350, end: 460 }, room)).toBeUndefined();
  // Too tall for the room: the field, over its answers.
  expect(typedOffset(500, -300, { start: 150, end: 700 }, room)).toBe(450);
});

it("puts a chat come back to at its newest end only where it was there, and never past it", () => {
  expect(returnOffset(-310, 0, false)).toBe(0);
  expect(returnOffset(0, 0, false)).toBeUndefined();
  // Up the thread: left there, unless the keyboard that made the room under it is gone.
  expect(returnOffset(900, 0, true)).toBeUndefined();
  expect(returnOffset(-150, 0, true)).toBe(0);
});

it.each(["command_approval", "secret_request", "sign_in"])("opens the chat at the card that waits, a form's too: %s", (kind) => {
  const items = [{ message: { messageId: "m1" } }, { message: { messageId: "m2", item: { kind, requestId: "Q2" } } }, { message: { messageId: "m3" } }] as unknown as ChatItem[];
  expect(cardOf(items, "Q2")).toBe("m2");
  expect(cardOf(items, "Q3")).toBeUndefined();
});

it("restores the exact line of a message across new rows, growing replies, and trims (property + M13/M14/M15)", () => {
  // Deterministic PRNG so the property test covers hundreds of layouts reproducibly.
  let seed = 0x5f3759df;
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  const randInt = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));

  const stack = (items: readonly { id: string; seq: number; height: number }[], header = 80, footer = 100) => {
    let y = header;
    const cells: ScrollCell[] = items.map((m, index) => {
      const c: ScrollCell = { id: m.id, seq: m.seq, index, y, height: m.height };
      y += m.height;
      return c;
    });
    return { cells, contentHeight: y + footer };
  };

  // Property: for random rows (including 0 and 5,000 px high), any offset, and any mix of new rows, growing replies
  // (including the anchored message itself), and trims in between, the same line of the same message lands at the same
  // height on screen within 1 px (unless that row was trimmed or clamped by shorter content).
  for (let trial = 0; trial < 250; trial++) {
    const viewport = randInt(500, 1000);
    const bars = { top: randInt(40, 140), composer: randInt(50, 120) };
    const count = randInt(2, 16);
    const pickHeight = () => {
      const r = rand();
      if (r < 0.12) return 0;
      if (r < 0.28) return 5000;
      if (r < 0.5) return randInt(600, 2500);
      return randInt(32, 320);
    };
    const beforeItems = Array.from({ length: count }, (_, i) => ({
      id: `m${String(count - i)}`,
      seq: count - i,
      height: pickHeight(),
    }));
    const before = stack(beforeItems);
    const maxBefore = Math.max(0, before.contentHeight - viewport);
    const offset = maxBefore === 0 ? 0 : randInt(0, maxBefore);
    const place = readingPlace(before.cells, offset, viewport, bars);
    if (place === null) {
      // Only happens when no positive-height row overlaps the viewport (e.g. only 0-height rows or header/footer).
      expect(before.cells.every((c) => Math.min(c.y + c.height, offset + viewport) <= Math.max(c.y, offset))).toBe(true);
      continue;
    }
    const anchorBefore = before.cells.find((c) => c.id === place.anchorId)!;
    // Pick an arbitrary line inside the anchored message (`d` px below its top edge) and record its screen y.
    const lineDown = anchorBefore.height > 0 ? rand() * anchorBefore.height : 0;
    const screenYBefore = offset + viewport - (anchorBefore.y + anchorBefore.height - lineDown);

    // Mutate the thread: prepend 0..4 new rows, grow existing rows (including anchor itself), and trim 0..3 oldest.
    const prepended = Array.from({ length: randInt(0, 4) }, (_, i) => ({
      id: `new${String(i)}`,
      seq: count + 4 - i,
      height: pickHeight(),
    }));
    const grown = beforeItems.map((m) => ({
      ...m,
      height: rand() < 0.4 ? m.height + randInt(0, 1200) : m.height,
    }));
    const trimCount = randInt(0, Math.min(3, grown.length - 1));
    const afterItems = [...prepended, ...grown.slice(0, grown.length - trimCount)];
    const after = stack(afterItems);
    const anchorAfter = after.cells.find((c) => c.id === place.anchorId);
    if (anchorAfter === undefined) continue; // Anchored message was trimmed.

    const rawTarget = anchorAfter.y + anchorAfter.height - viewport + place.edge;
    const restored = restoreOffset(anchorAfter, place.edge, viewport, after.contentHeight);
    const maxAfter = Math.max(0, after.contentHeight - viewport);
    const screenYAfter = restored + viewport - (anchorAfter.y + anchorAfter.height - lineDown);
    if (rawTarget >= 0 && rawTarget <= maxAfter) {
      expect(Math.abs(screenYAfter - screenYBefore), `trial ${String(trial)}`).toBeLessThanOrEqual(1);
    } else {
      expect(restored).toBe(Math.max(0, Math.min(rawTarget, maxAfter)));
    }
  }

  const VIEWPORT = 800;
  const BARS = { top: 100, composer: 80 };
  const makeCells = (heights: readonly number[]) =>
    stack(heights.map((height, i) => ({ id: `msg${String(heights.length - i)}`, seq: heights.length - i, height })));

  // Named regression (M13): scrolled deep into a 2,000 px tall reply after a 600 px reply scrolled out of view;
  // geometry picks msg1 at its exact offset, and a new 400 px reply arriving while away shifts the scroll offset by
  // +400 px so the exact line being read stays at the exact same screen height (never jumps back to offscreen msg2).
  {
    const before = makeCells([700, 600, 2000]);
    const place = readingPlace(before.cells, 2460, VIEWPORT, BARS);
    expect(place).toEqual({ anchorId: "msg1", oldestSeq: 1, rows: 3, edge: -120 });
    const after = makeCells([400, 700, 600, 2000]);
    const anchor = after.cells.find((c) => c.id === place!.anchorId)!;
    expect(restoreOffset(anchor, place!.edge, VIEWPORT, after.contentHeight)).toBe(2860);
  }

  // Named regression (M14): genuinely readable short reply (240 px, sitting squarely in the readable band) beside a
  // 3,000 px tall reply. Regardless of which visible row is chosen, saving its top-edge distance restores the exact
  // offset (+400 px after a new 400 px message arrives) with 0 px drift instead of jumping 2,480 px to msg1's start.
  {
    const before = makeCells([700, 240, 3000]);
    const place = readingPlace(before.cells, 840, VIEWPORT, BARS);
    expect(place).not.toBeNull();
    const after = makeCells([400, 700, 240, 3000]);
    const anchor = after.cells.find((c) => c.id === place!.anchorId)!;
    expect(restoreOffset(anchor, place!.edge, VIEWPORT, after.contentHeight)).toBe(1240);
  }

  // Named regression (M15): [700, 2000, 1200] scrolled back down to y = 2000 so only a 20 px sliver of msg1 remains
  // under the top bar while msg2 covers the entire readable band. Geometry picks msg2 (never stale msg1), and after a
  // new 400 px message arrives while away, restores offset 2400 (0 px drift, never jumping 1,280 px away).
  {
    const before = makeCells([700, 2000, 1200]);
    const place = readingPlace(before.cells, 2000, VIEWPORT, BARS);
    expect(place).toEqual({ anchorId: "msg2", oldestSeq: 1, rows: 3, edge: 20 });
    const after = makeCells([400, 700, 2000, 1200]);
    const anchor = after.cells.find((c) => c.id === place!.anchorId)!;
    expect(restoreOffset(anchor, place!.edge, VIEWPORT, after.contentHeight)).toBe(2400);
  }

  // threadCells skips non-message rows (date separators) and unmeasured cells; visibleRowsIn drops offscreen rows.
  const rows: ThreadRow[] = [
    { t: "item", id: "m2", side: "them", first: true, item: { message: { seq: 2, messageId: "m2" } } as unknown as ChatItem },
    { t: "time", id: "t1", at: "2026-12-30T10:00:00Z" },
    { t: "item", id: "m1", side: "them", first: true, item: { message: { seq: 1, messageId: "m1" } } as unknown as ChatItem },
  ];
  const boxes = new Map<string, CellBox>([
    ["m2", { y: 80, height: 600 }],
    ["t1", { y: 680, height: 30 }],
    ["m1", { y: 710, height: 2000 }],
  ]);
  expect(threadCells(rows, boxes)).toEqual([
    { id: "m2", seq: 2, index: 0, y: 80, height: 600 },
    { id: "m1", seq: 1, index: 2, y: 710, height: 2000 },
  ]);
  expect(visibleRowsIn(rows, boxes, 1200, VIEWPORT)).toEqual([rows[2]]);
  expect(visibleRowsIn(rows, boxes, 0, VIEWPORT)).toEqual(rows);
});
