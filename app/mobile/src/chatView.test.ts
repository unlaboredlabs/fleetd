import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { expect, it } from "vitest";
import { aimOf, chatStarters, bubbles, cardOf, isPutAway, liveVisibleRows, openAskParts, openWordParts, pickVisibleScroll, previewOf, returnOffset, SCROLL_FALLBACK_VIEWABILITY, SCROLL_PRESENT_VIEWABILITY, SCROLL_READABLE_VIEWABILITY, selectThread, threadRows, typedOffset, unmarked, withScreens, type ThreadRow, type VisibleScrollRow } from "./chatView";
import { chatItems, emptyChat, type ChatItem, type ChatMessage, type ProjectSummary } from "./desktop";
import { fakeHub } from "./hub/fake";
import { parseReportBlock } from "./report";
import { Session } from "./session";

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

it("matches plain geometry across scroll directions, data resets, and short/tall/zero-height layouts with real ViewabilityHelper and Session", async () => {
  // Load React Native's real ViewabilityHelper so resetViewableIndices() and callback skipping match the app.
  const req = createRequire(import.meta.url);
  const babel = req("@babel/core") as { transformSync: (code: string, opts: object) => { code: string } };
  const vlPkg = createRequire(req.resolve("react-native/package.json")).resolve("@react-native/virtualized-lists/package.json");
  const helperSrc = readFileSync(path.join(path.dirname(vlPkg), "Lists/ViewabilityHelper.js"), "utf8");
  const helperJs = babel.transformSync(helperSrc, {
    configFile: false,
    babelrc: false,
    plugins: ["@babel/plugin-transform-flow-strip-types", "@babel/plugin-transform-modules-commonjs"],
  }).code;
  const helperMod: { exports: { default?: unknown } } = { exports: {} };
  const loadHelper = new Function("require", "module", "exports", helperJs) as (r: (id: string) => unknown, m: object, e: object) => void;
  loadHelper((id) => (id === "invariant" ? (cond: unknown, msg: string) => { if (!cond) throw new Error(msg); } : {}), helperMod, helperMod.exports);
  type Helper = {
    resetViewableIndices: () => void;
    onUpdate: (
      props: { getItemCount: () => number },
      offset: number,
      viewport: number,
      metrics: { getCellMetrics: (i: number) => { offset: number; length: number } },
      token: (i: number) => VisibleScrollRow & { key: string; isViewable: boolean },
      cb: (info: { viewableItems: VisibleScrollRow[] }) => void,
    ) => void;
  };
  const ViewabilityHelper = (helperMod.exports.default ?? helperMod.exports) as new (config: object) => Helper;

  const VIEWPORT = 800;
  const REF = { machineId: "m1", projectId: "inbox" };
  const KEY = "m1/inbox";
  const SHOP_KEY = "m1/shop";
  const AT = "2026-10-28T10:00:00Z";
  const makeMsg = (seq: number): ChatMessage => ({
    messageId: `msg${String(seq)}`,
    projectRef: REF,
    seq,
    author: "lead",
    text: "reply",
    state: "final",
    createdAt: AT,
  });
  const makeSession = async (count: number) => {
    const hub = fakeHub();
    const session = new Session({ hub: "http://devbox:4790", key: "key_abc", transport: hub.transport, now: () => Date.parse(AT), newId: () => "c1" });
    session.start();
    hub.ready();
    hub.link.frame({
      t: "snapshot",
      cursor: 1,
      attention: [],
      machines: [],
      projects: [
        { machineId: "m1", projectId: "inbox", title: "Ada", workspaceRoot: "/home/devbox/inbox", lastActivityAt: AT, threads: { running: 0, waiting: 0, failed: 0, idle: 0 } },
        { machineId: "m1", projectId: "shop", title: "storefront", workspaceRoot: "/home/devbox/shop", lastActivityAt: AT, threads: { running: 0, waiting: 0, failed: 0, idle: 0 } },
      ],
      chats: [{ projectRef: REF, lastSeq: count, leadWorking: false, needsYou: false }],
    });
    session.openChat(KEY);
    const msgs = Array.from({ length: count }, (_, i) => makeMsg(i + 1));
    hub.answer("chat_history", { messages: msgs, moreBefore: false, moreAfter: false, state: { projectRef: REF, lastSeq: count, leadWorking: false, needsYou: false } });
    for (let i = 0; i < 10; i++) await Promise.resolve();
    return { hub, session };
  };

  // Plain geometry oracle: oldest row >= 60% visible (or entirely visible), else newest covering >= 25% of viewport.
  const geometryAt = (metrics: readonly (readonly [number, number])[], scrollOffset: number) => {
    const readable: number[] = [];
    const fallback: number[] = [];
    const onScreen: number[] = [];
    for (let i = 0; i < metrics.length; i++) {
      const [offset, length] = metrics[i]!;
      const top = Math.floor(offset - scrollOffset);
      const bottom = Math.floor(top + length);
      if (top < VIEWPORT && bottom > 0) {
        const visible = Math.max(0, Math.min(bottom, VIEWPORT) - Math.max(top, 0));
        const entire = top >= 0 && bottom <= VIEWPORT && bottom > top;
        onScreen.push(i);
        if (entire || (length > 0 && (100 * visible) / length >= 60)) readable.push(i);
        if (entire || (100 * visible) / VIEWPORT >= 25) fallback.push(i);
      }
    }
    const chosenIndex = readable.length > 0 ? Math.max(...readable) : fallback.length > 0 ? Math.min(...fallback) : undefined;
    return { readable, fallback, onScreen, chosenIndex };
  };

  const makeHarness = (lengths: readonly number[], session?: Session) => {
    let off = 80;
    const metrics: (readonly [number, number])[] = lengths.map((length) => {
      const cur = [off, length] as const;
      off += length;
      return cur;
    });
    const rows: VisibleScrollRow[] = lengths.map((_, i) => {
      const seq = lengths.length - i;
      return {
        index: i,
        item: { t: "item", id: `msg${String(seq)}`, side: "in", first: true, item: { message: { seq, messageId: `msg${String(seq)}` } } } as unknown as ThreadRow,
      };
    });
    const readableHelper = new ViewabilityHelper(SCROLL_READABLE_VIEWABILITY);
    const fallbackHelper = new ViewabilityHelper(SCROLL_FALLBACK_VIEWABILITY);
    const presentHelper = new ViewabilityHelper(SCROLL_PRESENT_VIEWABILITY);
    let readable: VisibleScrollRow[] = [];
    let fallback: VisibleScrollRow[] = [];
    let present: VisibleScrollRow[] | undefined = undefined;
    let last = pickVisibleScroll(readable, fallback, present);
    const props = { getItemCount: () => rows.length };
    const lm = { getCellMetrics: (i: number) => ({ offset: metrics[i]![0], length: metrics[i]![1] }) };
    const token = (i: number) => ({ ...rows[i]!, key: `k${String(i)}`, isViewable: true });
    const record = () => {
      last = pickVisibleScroll(readable, fallback, present);
      if (session !== undefined && last !== null) session.scrolledTo(KEY, { ...last, newestSeq: lengths.length });
    };
    return {
      metrics,
      rows,
      maxY: Math.max(0, off - VIEWPORT),
      reset: () => {
        presentHelper.resetViewableIndices();
        readableHelper.resetViewableIndices();
        fallbackHelper.resetViewableIndices();
      },
      scrollTo: (offset: number) => {
        if (session !== undefined) session.scrolledTo(KEY, { offset, newestSeq: lengths.length });
        presentHelper.onUpdate(props, offset, VIEWPORT, lm, token, ({ viewableItems }) => {
          present = viewableItems;
          record();
        });
        readableHelper.onUpdate(props, offset, VIEWPORT, lm, token, ({ viewableItems }) => {
          readable = viewableItems;
          record();
        });
        fallbackHelper.onUpdate(props, offset, VIEWPORT, lm, token, ({ viewableItems }) => {
          fallback = viewableItems;
          record();
        });
        return last;
      },
      present: () => present,
    };
  };

  // Table sweep: every layout scrolled end-to-end in 20 px steps, both directions, with and without a mid-scroll data reset.
  const cases: readonly (readonly [string, readonly number[]])[] = [
    ["[short, tall]", [600, 2000]],
    ["[tall, short]", [2000, 600]],
    ["[tall, tall]", [2000, 2000]],
    ["[short, short, tall]", [700, 600, 2000]],
    ["[short, zero-height, tall]", [600, 0, 2000]],
  ];
  for (const [name, lengths] of cases) {
    for (const dir of ["up", "down"] as const) {
      for (const withReset of [false, true]) {
        const { hub, session } = await makeSession(lengths.length);
        const h = makeHarness(lengths, session);
        const ys: number[] = [];
        for (let y = 0; y <= h.maxY; y += 20) ys.push(y);
        if (dir === "down") ys.reverse();
        const resetStep = withReset ? Math.floor(ys.length / 2) : -1;
        for (let step = 0; step < ys.length; step++) {
          const y = ys[step]!;
          if (step === resetStep) h.reset();
          const picked = h.scrollTo(y);
          const geo = geometryAt(h.metrics, y);
          const wantId = geo.chosenIndex === undefined ? undefined : `msg${String(lengths.length - geo.chosenIndex)}`;
          expect(picked?.anchorId, `${name} ${dir} reset=${String(withReset)} y=${String(y)}`).toBe(wantId);
          // Unread flush keeps exactly the cached rows that are truly on screen.
          const allRows = h.rows.map((r) => r.item);
          const wantOnScreen = geo.onScreen.map((i) => h.rows[i]!.item);
          expect(liveVisibleRows(allRows, h.present()), `${name} flush ${dir} y=${String(y)}`).toEqual(wantOnScreen);
        }
        // Final scrolled position (> 0) restores the expected message in Session after a new reply arrives while away.
        const endY = ys[ys.length - 1]!;
        if (endY > 0) {
          const endGeo = geometryAt(h.metrics, endY);
          const wantEndId = `msg${String(lengths.length - endGeo.chosenIndex!)}`;
          session.openChat(SHOP_KEY);
          session.leaveChat(KEY);
          session.closeWindow(KEY);
          hub.link.frame({ t: "event", seq: 20, at: AT, type: "chat.message", data: { projectRef: REF, message: makeMsg(lengths.length + 1) } });
          expect(session.scrollPlace(KEY), `${name} ${dir} reset=${String(withReset)} session restore`).toEqual({ restoreId: wantEndId });
        }
        session.stop();
      }
    }
  }

  // Named regression: edge sliver of tall reply under top bar while 600 pt reply sits in view.
  const sliver = makeHarness([700, 600, 2000]);
  expect(sliver.scrollTo(600)).toEqual({ rows: 2, oldestSeq: 2, anchorId: "msg2" });
  const a = aimOf(0.5, 600, VIEWPORT, 100, 80);
  expect(Math.abs(780 - a.viewPosition * (VIEWPORT - 600) - a.viewOffset - 600)).toBeLessThan(150);

  // Named regression (M13): streaming data reset right as the last readable row drops under 60% mid-scroll;
  // continuing into the tall reply restores msg1 (never offscreen msg2), and scrolling back down self-heals to msg2.
  for (const resetAt1040 of [false, true]) {
    const { hub, session } = await makeSession(3);
    const run = makeHarness([700, 600, 2000], session);
    for (let y = 1020; y <= 2460; y += 20) {
      if (resetAt1040 && y === 1040) run.reset();
      run.scrollTo(y);
    }
    expect(liveVisibleRows([run.rows[1]!.item], run.present())).toEqual([]);
    session.openChat(SHOP_KEY);
    session.leaveChat(KEY);
    session.closeWindow(KEY);
    hub.link.frame({ t: "event", seq: 20, at: AT, type: "chat.message", data: { projectRef: REF, message: makeMsg(4) } });
    expect(session.scrollPlace(KEY)).toEqual({ restoreId: "msg1" });
    expect(run.scrollTo(600)).toEqual({ rows: 2, oldestSeq: 2, anchorId: "msg2" });
    expect(liveVisibleRows([run.rows[1]!.item], run.present())).toEqual([run.rows[1]!.item]);
    session.stop();
  }

  // Named regression (M14): genuinely readable short reply (180/240 = 75% visible, 22.5% < 25% of viewport)
  // beside a 3,000 pt reply stays anchored on msg2 (never jumps 2,480 pt to msg1) and stays in the unread flush.
  {
    const { hub, session } = await makeSession(3);
    const run = makeHarness([700, 240, 3000], session);
    for (let y = 780; y <= 840; y += 20) run.scrollTo(y);
    expect(liveVisibleRows([run.rows[1]!.item], run.present())).toEqual([run.rows[1]!.item]);
    session.openChat(SHOP_KEY);
    session.leaveChat(KEY);
    session.closeWindow(KEY);
    hub.link.frame({ t: "event", seq: 20, at: AT, type: "chat.message", data: { projectRef: REF, message: makeMsg(4) } });
    expect(session.scrollPlace(KEY)).toEqual({ restoreId: "msg2" });
    const a14 = aimOf(0.5, 240, VIEWPORT, 100, 80);
    expect(Math.abs(780 - a14.viewPosition * (VIEWPORT - 240) - a14.viewOffset - 840)).toBeLessThan(350);
    session.stop();
  }

  // Non-message row (date separator) in the readable set still falls back to the tall reply behind it.
  const sep: VisibleScrollRow = { index: 1, item: { t: "time", id: "t1", at: "2026-12-30T10:00:00Z" } };
  const tallRow: VisibleScrollRow = {
    index: 0,
    item: { t: "item", id: "msg2", side: "in", first: true, item: { message: { seq: 2, messageId: "msg2" } } } as unknown as ThreadRow,
  };
  expect(pickVisibleScroll([sep], [tallRow, sep], [tallRow, sep])).toEqual({ rows: 2, oldestSeq: 2, anchorId: "msg2" });
});
