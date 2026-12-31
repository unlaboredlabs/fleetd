import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { expect, it } from "vitest";
import { chatStarters, bubbles, cardOf, foldedRunOf, holdFrom, isPutAway, needsOlderToFill, openAskParts, openWordParts, previewOf, relayToggleOffset, returnOffset, seenSeq, selectThread, threadRows, typedOffset, unmarked, withScreens } from "./chatView";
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

it("collapses a folded bot-to-bot relay run to one row so older messages stay in view", () => {
  const ref = { machineId: "devbox", projectId: "shop" };
  const msg = (seq: number, author: "human" | "lead" | "agent", text: string, minute: number, extra: Partial<ChatMessage> = {}): ChatMessage => ({
    messageId: `m${String(seq)}`,
    projectRef: ref,
    seq,
    author,
    text,
    state: "final",
    createdAt: `2026-12-31T15:${String(minute).padStart(2, "0")}:00Z`,
    ...extra,
  });
  const relay = (seq: number, minute: number, incoming: boolean): ChatMessage =>
    msg(seq, "agent", `Relay ${String(seq)}`, minute, incoming ? { by: "QA", lead: { handle: "qa" } } : { by: "Shop", lead: { handle: "shop", to: "QA" } });
  const base = [msg(1, "human", "How is the release?", 0), msg(2, "lead", "Ready to ship.", 1)];
  const relays = Array.from({ length: 15 }, (_, i) => relay(3 + i, 2 + i, i % 2 === 0));
  const items = chatItems({ ...emptyChat, messages: [...base, ...relays] }, []);

  // Folded: all 15 relays become one fixed-height toggle row, right beside the lead's answer (no hidden zero-height rows).
  const folded = selectThread(undefined, undefined, "owner", [], false)(items).newestFirst;
  expect(folded.filter((r) => r.t === "item" && r.relays !== undefined)).toEqual([]);
  expect(folded[0]).toMatchObject({ t: "relayRun", id: "relays:m3", open: false, run: { key: "m3", bot: "QA", lastSeq: 17 } });
  expect(folded[0]?.t === "relayRun" ? folded[0].run.ids.length : 0).toBe(15);
  expect(folded[1]).toMatchObject({ t: "item", item: { id: "m2" } });
  // Seeing the folded line marks every message in the run read.
  expect(seenSeq([folded[0]!])).toBe(17);
  // Jumping to any message inside the folded run finds the run to open first.
  const run = foldedRunOf(folded, "m15");
  expect(run).toMatchObject({ key: "m3", bot: "QA" });
  expect(foldedRunOf(folded, "m3")).toMatchObject({ key: "m3", bot: "QA" });
  expect(foldedRunOf(folded, "m2")).toBeUndefined();

  // Expanded: all 15 message rows appear below the fixed-height toggle row (separate cell, so a tall first message
  // never grows the anchored toggle row and pushes it offscreen), and closing folds them back to 1.
  const openRuns = new Set([run!.key]);
  const expanded = selectThread(undefined, undefined, "owner", [], false, openRuns)(items).newestFirst;
  expect(expanded.filter((r) => r.t === "item" && r.relays?.key === "m3")).toHaveLength(15);
  expect(expanded[0]).toMatchObject({ t: "item", item: { id: "m17" }, relays: { key: "m3" } });
  expect(expanded[14]).toMatchObject({ t: "item", item: { id: "m3" }, relays: { key: "m3" } });
  expect(expanded[15]).toMatchObject({ t: "relayRun", id: "relays:m3", open: true, run: { key: "m3" } });
  expect(expanded[16]).toMatchObject({ t: "item", item: { id: "m2" } });
  // While open, seeing only the toggle line does not mark unseen tail messages read; seeing m3 marks only seq 3.
  expect(seenSeq([expanded[15]!])).toBeUndefined();
  expect(seenSeq([expanded[15]!, expanded[14]!])).toBe(3);
  expect(foldedRunOf(expanded, "m15", openRuns)).toBeUndefined();

  // A screen card in the middle of a folded run still splits it into two folded runs around the card.
  const split = selectThread(undefined, undefined, "owner", [{ id: "s1", at: "2026-12-31T15:08:30Z" }], false)(items).newestFirst;
  expect(split.filter((r) => r.t === "item" && r.relays !== undefined)).toEqual([]);
  const screenAt = split.findIndex((r) => r.t === "screen");
  expect(screenAt).toBe(1);
  expect(split[0]).toMatchObject({ t: "relayRun", open: false, run: { bot: "QA" } });
  expect(split[2]).toMatchObject({ t: "relayRun", open: false, run: { bot: "QA" } });

  // A page that folds shorter than (or equal to, under flexGrow: 1) the screen fetches older history while more exists.
  expect(needsOlderToFill(320, 874, { loaded: true, hasOlder: true, loadingOlder: false }, false)).toBe(true);
  expect(needsOlderToFill(874, 874, { loaded: true, hasOlder: true, loadingOlder: false }, false)).toBe(true);
  expect(needsOlderToFill(900, 874, { loaded: true, hasOlder: true, loadingOlder: false }, false)).toBe(false);
  expect(needsOlderToFill(874, 874, { loaded: true, hasOlder: false, loadingOlder: false }, false)).toBe(false);
  expect(needsOlderToFill(320, 874, { loaded: true, hasOlder: true, loadingOlder: true }, false)).toBe(false);
  expect(needsOlderToFill(320, 874, { loaded: true, hasOlder: true, loadingOlder: false }, true)).toBe(false);

  // Expanding a folded line tracks the toggle row's own origin (distance from the newest end) across VirtualizedList
  // batches and clamps to the scroll range, ignoring older pages arriving above the toggle; closing restores offset.
  expect(holdFrom(false, false, undefined)).toBeUndefined();
  expect(holdFrom(false, false, undefined, 0)).toBe(0);
  expect(holdFrom(false, false, undefined, 2)).toBe(2);
  const opening = { open: true, y: 0, origin: 100, lastOrigin: 100, atNewest: false };
  // Batch 0 spacer + batch 1 tall relay below the toggle: shifts by the toggle's own origin delta, clamped to max.
  expect(relayToggleOffset(opening, 1010, 0, 4110, 874)).toBe(910);
  expect(relayToggleOffset({ ...opening, lastOrigin: 1010 }, 4090, 0, 7190, 874)).toBe(3990);
  // Short chat: clamped to content - visible so the toggle and older messages stay at the top of the screen.
  expect(relayToggleOffset(opening, 1166, 0, 1502, 874)).toBe(628);
  // An older 60-paragraph page arriving above the toggle grows content from 1502 to 2822 without moving the toggle's
  // origin (1166): no scroll happens, and even on the same frame as expansion it excludes the older page's height.
  expect(relayToggleOffset({ ...opening, lastOrigin: 1166 }, 1166, 0, 2822, 874)).toBeUndefined();
  expect(relayToggleOffset({ ...opening, lastOrigin: 1010 }, 1166, 0, 2822, 874)).toBe(1066);
  // Expanding a short 2-message run that still fits in the viewport never overscrolls past maxOffset = 0.
  expect(relayToggleOffset(opening, 260, 0, 874, 874)).toBe(0);
  // Closing at the newest end returns to 0; closing in the middle shifts back by the toggle's origin drop.
  expect(relayToggleOffset({ open: false, y: 4080, origin: 4610, lastOrigin: 4610, atNewest: true }, 100, 0, 874, 874)).toBe(0);
  expect(relayToggleOffset({ open: false, y: 3500, origin: 3600, lastOrigin: 3600, atNewest: false }, 2400, 0, 6800, 874)).toBe(2300);
  expect(relayToggleOffset({ open: false, y: 800, origin: 2000, lastOrigin: 2000, atNewest: false }, 800, 0, 6800, 874)).toBe(0);
  expect(relayToggleOffset({ open: false, y: 3500, origin: 3600, lastOrigin: 3600, atNewest: false }, 3600, 0, 8000, 874)).toBeUndefined();
});

it.each(["command_approval", "secret_request", "sign_in"])("opens the chat at the card that waits, a form's too: %s", (kind) => {
  const items = [{ message: { messageId: "m1" } }, { message: { messageId: "m2", item: { kind, requestId: "Q2" } } }, { message: { messageId: "m3" } }] as unknown as ChatItem[];
  expect(cardOf(items, "Q2")).toBe("m2");
  expect(cardOf(items, "Q3")).toBeUndefined();
});
