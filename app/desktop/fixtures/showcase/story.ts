// The landing page's hero film (qa/showcase.spec.ts's "showcase hero"): the hero's storefront, calmer, over two short
// requests. For the first, the carts, the lead answers with its three parts, three writers start in the panel one after
// another, #231 opens, a reviewer reads it, it merges, and the other two parts follow. For the second, one writer adds
// a search filter and #234 merges. The film loops, so its last frame must be its first: the chat opens on both requests
// already done, in the same words, and together they fill it: once both have played, the window shows what it showed at
// the start, and the first is typed again.
// The words are the ones the phone beside the laptop shows (site/README.md). The story keeps to the chat and the top of
// the panel: the phone covers the panel's lower half.
import { readFileSync } from "node:fs";
import { asText, isObject, type JsonObject, type JsonValue } from "../kit/json.ts";
import { arr } from "../kit/stress.ts";
import { Fixture, type Rows } from "../kit/fixture.ts";
import { firstProject, writeChat } from "../kit/chat.ts";
import { PICTURE } from "./pages.ts";
import { changesAnswers } from "../../src/renderer/screens/train/fixture.ts";

/** What is asked second, in the film. */
export const SECOND = "Let shoppers filter search by price and size.";

/** When each beat lands, in ms after the first send. */
export const STORY = {
  save: 2500,
  web: 2900,
  phone: 3300,
  up: 5400,
  review: 5800,
  merged: 8000,
  others: 9700,
  /** The second request is sent. */
  second: 13_500,
  filter: 15_700,
  filterUp: 17_800,
  filterReview: 18_200,
  filterMerged: 20_200,
} as const;
/**
 * The film, in ms: once round, so nine of the app's own 24-beat loops (renderer/ui/lib/beat.ts), and the working glyphs
 * end on the step they began on.
 */
export const LOOP = 9 * 24 * 120;

/** What the lead's words take to write: the app says "Writing", then shows them whole. */
const WRITES = 700;
/** How far into the film the first send is, about. */
const SENT = 2800;

/** The chat, once round: each request and what the lead says to it, from when, in ms after the first send. */
interface Line {
  readonly at: number;
  readonly author: "human" | "lead";
  readonly text: string;
  readonly picture?: string;
}
const chat = (request: string): readonly Line[] => [
  { at: 0, author: "human", text: request },
  { at: 800, author: "lead", text: "On it, in three parts, each with its own writer:\n- Carts saved per shopper\n- The web cart\n- The iPhone app’s cart" },
  { at: STORY.up + 150, author: "lead", text: "#231 is up: carts are saved per shopper. A reviewer is on it." },
  { at: STORY.merged + 150, author: "lead", text: "#231 merged. The web and iPhone parts are on their way." },
  { at: STORY.others + 150, author: "lead", text: "#232 and #233 merged too. A saved cart now comes back on the web and in the app.", picture: "cartPicture" },
  { at: STORY.second, author: "human", text: SECOND },
  { at: STORY.second + 800, author: "lead", text: "On it. One writer has the filter, and I’ll tell you when its PR is up." },
  { at: STORY.filterUp + 150, author: "lead", text: "#234 is up: price and size, side by side. A reviewer is on it." },
  { at: STORY.filterMerged + 150, author: "lead", text: "#234 merged. Search now filters by price and size." },
];
/** When the lead is at work on each: from the send to its last words. */
const TURNS = [
  { from: 0, to: STORY.others + 150 + WRITES },
  { from: STORY.second, to: STORY.filterMerged + 150 + WRITES },
] as const;

const REPO = "acme/storefront";
const ORDER = "W21";
const SEARCH = "W22";
const url = (n: number) => `https://github.com/${REPO}/pull/${String(n)}`;
const WRITER = { model: "claude-opus-5-6", modelName: "Opus 5.6", effort: "high" } as const;
const REVIEWER = { model: "gpt-6.3-astra", modelName: "GPT-6.3 Astra", effort: "high" } as const;

const cmd = (text: string): JsonObject => ({ kind: "command", text });
const edit = (path: string): JsonObject => ({ kind: "edit", path });
const read = (path: string): JsonObject => ({ kind: "read", path });

interface Agent {
  readonly id: string;
  readonly order: string;
  readonly role: "implementer" | "reviewer";
  readonly title: string;
  readonly from?: number;
  /** Its own turn ends, and it waits for its PR to merge. */
  readonly waits?: number;
  readonly to?: number;
  /** What it does from when, in ms after the send: the live feed says each as it comes. */
  readonly doing: ReadonlyArray<readonly [number, JsonObject]>;
}
const START = -1e9;
const AGENTS: readonly Agent[] = [
  // At work before and after: what each does last is what it did first.
  { id: "T55", order: "W20", role: "implementer", title: "Translate the checkout’s buttons", doing: [[START, edit("src/i18n/checkout.fr.json")], [7200, edit("src/i18n/checkout.nl.json")], [19_600, edit("src/i18n/checkout.fr.json")]] },
  { id: "T58", order: "W18", role: "implementer", title: "Apply gift cards before tax", doing: [[START, edit("src/checkout/giftCards.ts")], [4600, cmd("pnpm test checkout/tax")], [14_600, edit("src/checkout/giftCards.ts")]] },
  { id: "T61", order: ORDER, role: "implementer", title: "Save carts per shopper", from: STORY.save, waits: STORY.up, to: STORY.merged, doing: [[START, read("src/cart/store.ts")], [3900, edit("src/cart/store.ts")]] },
  { id: "T62", order: ORDER, role: "implementer", title: "Bring the cart back on the web", from: STORY.web, to: STORY.others, doing: [[START, read("web/cart/page.tsx")], [4300, edit("web/cart/restore.ts")], [6900, cmd("pnpm test web/cart")]] },
  { id: "T63", order: ORDER, role: "implementer", title: "Bring it back in the iPhone app", from: STORY.phone, to: STORY.others, doing: [[START, read("ios/Cart/CartView.swift")], [5000, edit("ios/Cart/CartStore.swift")], [8700, cmd("pnpm test ios/cart")]] },
  { id: "T64", order: ORDER, role: "reviewer", title: "Review #231", from: STORY.review, to: STORY.merged, doing: [[START, cmd("gh pr diff 231")], [6900, read("src/cart/store.ts")]] },
  { id: "T71", order: SEARCH, role: "implementer", title: "Filter search by price and size", from: STORY.filter, waits: STORY.filterUp, to: STORY.filterMerged, doing: [[START, read("src/search/query.ts")], [16_800, edit("src/search/filters.tsx")]] },
  { id: "T72", order: SEARCH, role: "reviewer", title: "Review #234", from: STORY.filterReview, to: STORY.filterMerged, doing: [[START, cmd("gh pr diff 234")]] },
];
const ORDERS = [
  { id: "W18", title: "Gift cards before tax" },
  { id: "W20", title: "Checkout in the shopper’s language" },
  { id: ORDER, title: "Saved carts on the web and the iPhone app" },
  { id: SEARCH, title: "Filter search results by price and size" },
] as const;
interface Pr {
  readonly n: number;
  readonly order: string;
  readonly task: string;
  readonly title: string;
  readonly branch: string;
  readonly up: number;
  readonly merged: number;
}
const PRS: readonly Pr[] = [
  { n: 231, order: ORDER, task: "T61", title: "Carts are saved per shopper", branch: "fleetd/saved-carts", up: STORY.up, merged: STORY.merged },
  { n: 232, order: ORDER, task: "T62", title: "The web cart comes back at sign-in", branch: "fleetd/web-cart", up: STORY.others, merged: STORY.others },
  { n: 233, order: ORDER, task: "T63", title: "The iPhone app picks up the saved cart", branch: "fleetd/iphone-cart", up: STORY.others, merged: STORY.others },
  { n: 234, order: SEARCH, task: "T71", title: "Search filters by price and size", branch: "fleetd/search-filter", up: STORY.filterUp, merged: STORY.filterMerged },
];

/** `hero`: the hero's storefront (index.ts), whose looks, clock and other bots this keeps. */
export const story = (hero: Fixture, request: string): Fixture => {
  const f = Fixture.from(hero, "showcase-story", "The hero's storefront with two requests sent, worked on and merged in half a minute, ending as it began: the film on the landing page's laptop.");
  // 9:41:30, as the laptop's menu bar and the phone say, with no minute turning over while it plays, nor since it last did.
  f.now = new Date(Date.parse(hero.now) + 50_000).toISOString();
  const ref = firstProject(f);
  const projectRef = { ...ref };
  const now = Date.parse(f.now);
  const iso = (ms: number) => new Date(now + ms).toISOString();

  // The chat as the film leaves it: its last time round, over the end of the one before. The chat's own line with the
  // time is far above, out of sight.
  const lines = chat(request);
  const file = (name: string) => ({ name: `${name}.jpg`, mime: "image/jpeg", data: readFileSync(new URL(`media/${name}.jpg`, import.meta.url)) });
  const past = [...lines.filter((l) => l.at >= STORY.second).map((l) => ({ ...l, at: l.at - 2 * LOOP })), ...lines.map((l) => ({ ...l, at: l.at - LOOP }))];
  const written = writeChat(
    f,
    ref,
    past.map((l) => ({
      author: l.author,
      text: l.text,
      minutesAgo: -(SENT + l.at) / 60_000,
      ...(l.picture === undefined ? {} : { attachments: [file(l.picture)] }),
    })),
  );

  // The hub says a picture's size, so its room is there before it is. The film shows the one it showed the last time round.
  // Its height also makes a round 848 px tall, a whole number of the recording's device pixels (2.3125 to one), so each
  // line ends on the very pixels it began on.
  const picture = written.flatMap((m) => arr(m["attachments"])).filter(isObject);
  for (const p of picture) Object.assign(p, PICTURE);

  // ---- the panel: the same board at every beat, each beat's rows told apart by their updatedAt ----
  const BEATS = [START, STORY.save, STORY.web, STORY.phone, STORY.up, STORY.review, STORY.merged, STORY.others, STORY.filter, STORY.filterUp, STORY.filterReview, STORY.filterMerged] as const;
  const stamp = (beat: number) => iso(-60_000 + BEATS.findIndex((b) => b === beat) * 1000);
  const at = (a: Agent, ms: number) => (a.from ?? START) <= ms && ms < (a.to ?? Infinity);
  const stateOf = (pr: Pr, ms: number) => (ms < pr.up ? undefined : ms < pr.merged ? "reviewing" : "merged");
  const lane = (a: Agent): JsonObject => ({
    laneId: a.id,
    role: a.role,
    taskId: a.id,
    threadRef: { machineId: ref.machineId, threadId: `s-${a.id}` },
    title: a.title,
    profile: "high",
    ...(a.role === "reviewer" ? REVIEWER : WRITER),
    // The one that will wait says so from the start: the live feed has it working until then (selectors.ts mergeLane).
    ...(a.waits === undefined ? { status: "working" } : { status: "idle", statusReason: `waiting on wait_ci for ${REPO}#${String(PRS.find((p) => p.task === a.id)?.n)} (until it merges)` }),
    startedAt: iso(a.from ?? -1_500_000),
  });
  const orders = BEATS.flatMap((ms) =>
    ORDERS.flatMap((o): JsonObject[] => {
      const lanes = AGENTS.filter((a) => a.order === o.id && at(a, ms)).map(lane);
      if (lanes.length === 0) return [];
      const prs = PRS.flatMap((p) => (p.order === o.id && stateOf(p, ms) !== undefined ? [{ ...p, state: stateOf(p, ms) }] : []));
      const settled = AGENTS.filter((a) => a.order === o.id && (a.to ?? Infinity) <= ms).length;
      return [
        {
          workstreamId: o.id,
          projectRef,
          title: o.title,
          state: "open",
          phase: "working",
          needsYou: 0,
          settled,
          // Those started so far: the panel counts any it isn't told of as "more".
          total: lanes.length + settled,
          lanes,
          prs: prs.map((p) => ({ changeId: `X${String(p.n)}`, repo: REPO, number: p.n, url: url(p.n), state: p.state ?? "", reviewsDone: p.state === "merged" ? 1 : 0, reviewsNeeded: 1, taskId: p.task })),
          createdAt: iso(o.id === ORDER || o.id === SEARCH ? 0 : -3_000_000),
          updatedAt: stamp(ms),
        },
      ];
    }),
  );
  const PASSING = { state: "passing", passed: 6, failed: 0, pending: 0 };
  const row = (n: number, title: string, branch: string, state: "reviewing" | "merged", updatedAt: string) => ({
    pr: {
      repo: REPO,
      number: n,
      url: url(n),
      title,
      branch,
      state: state === "merged" ? "merged" : "open",
      author: { role: "implementer", profile: "high", title, login: "acme-fleet" },
      review: state === "merged" ? { state: "approved", done: 1, needed: 1 } : { state: "pending", done: 0, needed: 1 },
      checks: PASSING,
      createdAt: updatedAt,
      updatedAt,
      ...(state === "merged" ? { mergedAt: updatedAt } : {}),
      queue: { changeId: `X${String(n)}`, state, length: state === "merged" ? 0 : 1 },
    },
    change: {
      changeId: `X${String(n)}`,
      projectRef,
      repo: REPO,
      prNumber: n,
      prUrl: url(n),
      branch,
      headSha: String(n).padStart(40, "a"),
      state,
      reviews: [],
      workstreamId: PRS.find((p) => p.n === n)?.order ?? "W17",
      createdAt: updatedAt,
      updatedAt,
      ...(state === "merged" ? { mergedSha: String(n).padStart(40, "d") } : {}),
    },
  });
  const changes = [
    ...BEATS.flatMap((ms) =>
      PRS.flatMap((p) => {
        const state = stateOf(p, ms);
        return state === undefined ? [] : [row(p.n, p.title, p.branch, state, stamp(ms))];
      }),
    ),
    row(228, "Product pages lazy-load their reviews", "fleetd/T44-lazy-reviews", "merged", iso(-3_600_000)),
    row(227, "Search suggests as you type", "fleetd/T43-search-suggest", "merged", iso(-7_200_000)),
  ];
  for (const tool of ["orders_board", "order_get", "pr_list", "changes_list", "browser_sessions", "agent_work", "pr_get"]) f.drop(tool);
  f.answer("orders_board", {}, { orders, trains: [], at: f.now });
  f.answer("orders_board", { projectRef }, { orders, trains: [], at: f.now });
  f.answer("pr_list", { projectRef }, { at: f.now, prs: changes.map((c) => c.pr) as unknown as JsonValue });
  for (const a of changesAnswers(projectRef, changes.map((c) => c.change))) f.answer("changes_list", a.input, a.output);
  f.answer("browser_sessions", { projectRef }, { sessions: [], retention: { retentionDays: 30, maxGbPerProject: 20 } });

  const rowsOf = (beat: number): Rows[] => [
    { tool: "orders_board", field: "orders", where: { updatedAt: stamp(beat) } },
    { tool: "pr_list", field: "prs", where: { updatedAt: stamp(beat) } },
    { tool: "changes_list", field: "changes", where: { updatedAt: stamp(beat) } },
  ];
  const listed = (a: Agent): Rows => ({ tool: "agents_list", field: "agents", where: { laneId: a.id } });
  f.hidden = [...BEATS.slice(1).flatMap(rowsOf), ...AGENTS.filter((a) => a.from !== undefined).map(listed)];

  // ---- what the hub sends once the request is in ----
  const projects = arr(f.snapshot?.["projects"]).filter(isObject);
  const machines = f.live.findLast((l) => l["full"] === true)?.["machines"];
  const live = (ms: number): JsonObject => {
    const lanes = AGENTS.filter((a) => (a.from ?? START) <= ms).map((a, i): JsonObject => {
      if (!at(a, ms)) return { laneId: a.id, status: "done" };
      if (ms >= (a.waits ?? Infinity)) return { laneId: a.id, status: "idle" };
      const [since, activity] = a.doing.findLast(([from]) => from <= ms) ?? [START, { kind: "thinking" }];
      return {
        laneId: a.id,
        status: "working",
        activity: { activity, since: iso(Math.max(since, a.from ?? -40_000)) },
        tokens: { input: 4200 + i * 311, output: 1100 + i * 57, cacheRead: 0, live: true },
        spark: { endAt: iso(-(now % 2000)), samples: Array.from({ length: 12 }, (_, k) => ((k * 7 + i * 13) % 50) + 4) },
      };
    });
    const running = lanes.filter((l) => l["status"] === "working").length;
    const perProject = projects.map((p) => ({
      projectRef: { machineId: asText(p["machineId"]), projectId: asText(p["projectId"]) },
      maxAgents: 12,
      running: p["projectId"] === ref.projectId ? running : 0,
      queued: 0,
    }));
    return { at: f.now, full: true, lanes, slots: { cap: 12, used: running, queued: 0, perProject }, ...(machines === undefined ? {} : { machines }) };
  };
  f.live = [live(-1)];

  let seq = 0;
  const event = (type: string, summary: string, data: JsonObject, over: JsonObject = {}): JsonObject => ({ seq: ++seq, at: f.now, type, summary, ...ref, data, ...over });
  type Frame = { ms: number; kind: "event" | "live" | "rows"; payload: JsonObject };
  const frames: Frame[] = [];
  const send = (ms: number, kind: Frame["kind"], payload: JsonObject) => frames.push({ ms, kind, payload });

  const message = (n: number, author: "human" | "lead", text: string, state: "final" | "streaming", ms: number, over: JsonObject = {}): JsonObject => ({
    messageId: `m${String(n)}`,
    projectRef,
    seq: n,
    author,
    text,
    attachments: [],
    createdAt: iso(SENT + ms),
    state,
    ...over,
  });
  lines.forEach((l, i) => {
    if (l.author === "human") return;
    const n = past.length + 1 + i;
    const said = (text: string, state: "final" | "streaming", over: JsonObject = {}) =>
      event("chat.message", "The lead in the chat", { projectRef, messageId: `m${String(n)}`, seq: n, author: "lead", state, message: message(n, "lead", text, state, l.at, over) });
    send(l.at, "event", said("", "streaming"));
    send(l.at + WRITES, "event", said(l.text, "final", l.picture === undefined ? {} : { attachments: picture }));
  });
  const waiting = (ms: number, leadWorking: boolean) => event("chat.waiting", "The lead's turn", { projectRef, needsYou: false, leadWorking, lastSeq: past.length + lines.filter((l) => l.at <= ms).length, lastMessageAt: iso(SENT + ms) }, { at: iso(SENT + ms) });
  // Its turns the last time round too: the reply each ended with says how long it took.
  seq = Math.max(...f.events.map((e) => Number(e["seq"])));
  f.events.push(...TURNS.flatMap((t) => [waiting(t.from - LOOP, true), waiting(t.to - LOOP, false)]));
  for (const t of TURNS) {
    send(t.from, "event", waiting(t.from, true));
    send(t.to, "event", waiting(t.to, false));
  }
  const orderOf = (id: string) => AGENTS.find((a) => a.id === id)?.order ?? ORDER;
  const task = (type: "started" | "completed", id: string) => event(`task.${type}`, `${id} ${type}`, { taskId: id, workstreamId: orderOf(id) }, { threadId: `s-${id}` });
  const opened = (n: number, order: string) => event("change.state", `X${String(n)} reviewing: ${REPO}#${String(n)}`, { changeId: `X${String(n)}`, repo: REPO, prNumber: n, from: "queued", to: "reviewing", workstreamId: order });
  const merged = (n: number, order: string) => event("pr.merged", `X${String(n)} merged: ${REPO}#${String(n)}`, { changeId: `X${String(n)}`, prNumber: n, repo: REPO, workstreamId: order });
  /** One beat: its rows in the place of the one before it, then what makes the app read them. */
  const beat = (ms: (typeof BEATS)[number], ...events: JsonObject[]) => {
    const before = BEATS[BEATS.findIndex((b) => b === ms) - 1] ?? START;
    send(ms, "rows", {
      hide: [...rowsOf(before), ...AGENTS.filter((a) => a.to === ms).map(listed)] as unknown as JsonValue,
      show: [...rowsOf(ms), ...AGENTS.filter((a) => a.from === ms).map(listed)] as unknown as JsonValue,
    });
    send(ms, "live", live(ms));
    for (const e of events) send(ms, "event", e);
  };

  beat(STORY.save, event("workstream.created", `${ORDER} created`, { workstreamId: ORDER }), task("started", "T61"));
  beat(STORY.web, task("started", "T62"));
  beat(STORY.phone, task("started", "T63"));
  beat(STORY.up, opened(231, ORDER));
  beat(STORY.review, task("started", "T64"));
  beat(STORY.merged, merged(231, ORDER), task("completed", "T61"), task("completed", "T64"));
  beat(STORY.others, merged(232, ORDER), merged(233, ORDER), task("completed", "T62"), task("completed", "T63"));
  beat(STORY.filter, event("workstream.created", `${SEARCH} created`, { workstreamId: SEARCH }), task("started", "T71"));
  beat(STORY.filterUp, opened(234, SEARCH));
  beat(STORY.filterReview, task("started", "T72"));
  beat(STORY.filterMerged, merged(234, SEARCH), task("completed", "T71"), task("completed", "T72"));
  // What each agent does next, as it comes.
  for (const ms of new Set(AGENTS.flatMap((a) => a.doing.map(([from]) => from)))) if (ms > 0) send(ms, "live", live(ms));

  // Each send plays its own part of the timeline.
  const asks = lines.flatMap((l, i) => (l.author === "human" ? [{ text: l.text, n: past.length + 1 + i, at: l.at, until: l.at < STORY.second ? STORY.second : Infinity }] : []));
  asks.forEach(({ text, n, at: sent, until }, i) => {
    f.answer("chat_send", { text }, { message: message(n, "human", text, "final", sent, { by: "laptop", clientRequestId: `showcase-${String(i + 1)}`, delivery: "turn" }) });
    f.then("chat_send", { text }, { frames: frames.filter((x) => x.ms >= sent && x.ms < until).map((x) => ({ ...x, ms: x.ms - sent })) });
  });
  // Reads after the chat's newest message, as the app makes once a message lands: nothing more.
  const last = past.length + lines.length;
  const state = { projectRef, needsYou: false, leadWorking: false, lastSeq: last, lastMessageAt: f.now };
  for (let after = 0; after <= last; after++) f.answer("chat_history", { projectRef, after }, { messages: [], moreBefore: after > 0, moreAfter: false, state });
  return f.settleAt(0);
};
