// The landing page's hero film (qa/showcase.spec.ts's "showcase hero"): the hero's storefront, calmer, playing one short
// story on its laptop once REQUEST is sent. The lead answers in two lines, its three writers start in the panel one
// after another and work, the first opens #231, a reviewer reads it, and it merges. The words are the ones the phone
// beside the laptop shows (site/README.md), a moment earlier. The story keeps to the chat and the top of the panel: the
// phone covers the panel's lower half.
import { asText, isObject, type JsonObject, type JsonValue } from "../kit/json.ts";
import { arr } from "../kit/stress.ts";
import { Fixture, type Rows } from "../kit/fixture.ts";
import { firstProject, writeChat } from "../kit/chat.ts";
import { changesAnswers } from "../../src/renderer/screens/train/fixture.ts";

/** When each beat lands, in ms after the send. */
export const STORY = {
  /** The lead writes, WRITES long; then its words show. */
  reply: 900,
  save: 3000,
  web: 3450,
  phone: 3900,
  up: 7200,
  review: 7700,
  merged: 10_600,
  end: 13_400,
} as const;

/** What the lead's words take to write: the app says "Writing", then shows them whole. */
const WRITES = 700;
/** How far into the film the send is, about: the turn's clock in the chat starts there. */
const SENT = 2800;

const REPO = "acme/storefront";
const ORDER = "W21";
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
  { id: "T51", order: "W19", role: "implementer", title: "Add a price filter to search", doing: [[START, edit("src/search/filters.tsx")], [5700, cmd("pnpm test search")]] },
  { id: "T55", order: "W20", role: "implementer", title: "Translate the checkout’s buttons", doing: [[START, edit("src/i18n/checkout.fr.json")], [8900, edit("src/i18n/checkout.nl.json")]] },
  { id: "T61", order: ORDER, role: "implementer", title: "Save carts per shopper", from: STORY.save, waits: STORY.up, to: STORY.merged, doing: [[START, read("src/cart/store.ts")], [4600, edit("src/cart/store.ts")], [6100, cmd("pnpm test cart/store")]] },
  { id: "T62", order: ORDER, role: "implementer", title: "Bring the cart back on the web", from: STORY.web, doing: [[START, read("web/cart/page.tsx")], [5200, edit("web/cart/restore.ts")], [9600, cmd("pnpm test web/cart")]] },
  { id: "T63", order: ORDER, role: "implementer", title: "Bring it back in the iPhone app", from: STORY.phone, doing: [[START, read("ios/Cart/CartView.swift")], [6600, edit("ios/Cart/CartStore.swift")]] },
  { id: "T64", order: ORDER, role: "reviewer", title: "Review #231", from: STORY.review, to: STORY.merged, doing: [[START, cmd("gh pr diff 231")], [9200, read("src/cart/store.ts")]] },
];
const ORDERS = [
  { id: "W19", title: "Filter search results by price" },
  { id: "W20", title: "Checkout in the shopper’s language" },
  { id: ORDER, title: "Saved carts on the web and the iPhone app" },
] as const;

/** `hero`: the hero's storefront (index.ts), whose looks, clock and other bots this keeps. */
export const story = (hero: Fixture, request: string): Fixture => {
  const f = Fixture.from(hero, "showcase-story", "The hero's storefront with three agents' worth of one request, sent and merged in a dozen seconds: the film on the landing page's laptop.");
  // 9:41:05, as the laptop's menu bar and the phone say, with no minute turning over while it plays.
  f.now = new Date(Date.parse(hero.now) + 25_000).toISOString();
  const ref = firstProject(f);
  const projectRef = { ...ref };
  const now = Date.parse(f.now);
  const iso = (ms: number) => new Date(now + ms).toISOString();

  writeChat(f, ref, [
    { author: "human", text: "Let shoppers filter search by price.", minutesAgo: 44 },
    { author: "lead", text: "On it. A writer has the filter; I’ll tell you when its PR is up.", minutesAgo: 43 },
    { author: "human", text: "The checkout should speak the shopper’s language.", minutesAgo: 9 },
    { author: "lead", text: "Starting with French and Dutch. A writer is on the buttons now.", minutesAgo: 8 },
  ]);
  const FIRST = 5;

  // ---- the panel: the same board at every beat, each beat's rows told apart by their updatedAt ----
  const BEATS = [START, STORY.save, STORY.web, STORY.phone, STORY.up, STORY.review, STORY.merged] as const;
  const stamp = (beat: number) => iso(-60_000 + BEATS.findIndex((b) => b === beat) * 1000);
  const at = (a: Agent, ms: number) => (a.from ?? START) <= ms && ms < (a.to ?? Infinity);
  const pr231 = (ms: number): JsonObject | undefined => (ms < STORY.up ? undefined : { state: ms >= STORY.merged ? "merged" : "reviewing" });
  const lane = (a: Agent): JsonObject => ({
    laneId: a.id,
    role: a.role,
    taskId: a.id,
    threadRef: { machineId: ref.machineId, threadId: `s-${a.id}` },
    title: a.title,
    profile: "high",
    ...(a.role === "reviewer" ? REVIEWER : WRITER),
    // The one that will wait says so from the start: the live feed has it working until then (selectors.ts mergeLane).
    ...(a.waits === undefined ? { status: "working" } : { status: "idle", statusReason: `waiting on wait_ci for ${REPO}#231 (until it merges)` }),
    startedAt: iso(a.from ?? -1_500_000),
  });
  const orders = BEATS.flatMap((ms) =>
    ORDERS.flatMap((o): JsonObject[] => {
      const lanes = AGENTS.filter((a) => a.order === o.id && at(a, ms)).map(lane);
      if (lanes.length === 0) return [];
      const pr = o.id === ORDER ? pr231(ms) : undefined;
      const merged = pr?.["state"] === "merged";
      return [
        {
          workstreamId: o.id,
          projectRef,
          title: o.title,
          state: "open",
          phase: "working",
          needsYou: 0,
          settled: merged ? 2 : 0,
          // Those started so far: the panel counts any it isn't told of as "more".
          total: lanes.length + (merged ? 2 : 0),
          lanes,
          prs: pr === undefined ? [] : [{ changeId: "X231", repo: REPO, number: 231, url: url(231), state: pr["state"] ?? "", reviewsDone: merged ? 1 : 0, reviewsNeeded: 1, taskId: "T61" }],
          createdAt: iso(o.id === ORDER ? 0 : -3_000_000),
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
      workstreamId: n === 231 ? ORDER : "W17",
      createdAt: updatedAt,
      updatedAt,
      ...(state === "merged" ? { mergedSha: String(n).padStart(40, "d") } : {}),
    },
  });
  const changes = [
    ...BEATS.flatMap((ms) => {
      const state = pr231(ms)?.["state"];
      return state === undefined ? [] : [row(231, "Carts are saved per shopper", "fleetd/T61-saved-carts", state === "merged" ? "merged" : "reviewing", stamp(ms))];
    }),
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
  let last = FIRST;
  /** The lead begins on `text` at `ms` and has said it WRITES later. */
  const lead = (ms: number, text: string) => {
    const n = ++last;
    const said = (words: string, state: "final" | "streaming") =>
      event("chat.message", "The lead in the chat", { projectRef, messageId: `m${String(n)}`, seq: n, author: "lead", state, message: message(n, "lead", words, state, ms) });
    send(ms, "event", said("", "streaming"));
    send(ms + WRITES, "event", said(text, "final"));
  };
  const waiting = (leadWorking: boolean) => event("chat.waiting", "The lead's turn", { projectRef, needsYou: false, leadWorking, lastSeq: last, lastMessageAt: iso(SENT) }, { at: iso(SENT) });
  const task = (type: "started" | "completed", id: string) => event(`task.${type}`, `${id} ${type}`, { taskId: id, workstreamId: ORDER }, { threadId: `s-${id}` });
  const change = (from: string, to: string) => event("change.state", `X231 ${to}: ${REPO}#231`, { changeId: "X231", repo: REPO, prNumber: 231, from, to, workstreamId: ORDER });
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

  send(0, "event", waiting(true));
  lead(STORY.reply, "On it, in three parts, each with its own writer: carts saved per shopper, the web cart, and the iPhone app’s cart.");
  beat(STORY.save, event("workstream.created", `${ORDER} created`, { workstreamId: ORDER }), task("started", "T61"));
  beat(STORY.web, task("started", "T62"));
  beat(STORY.phone, task("started", "T63"));
  beat(STORY.up, change("queued", "reviewing"));
  beat(STORY.review, task("started", "T64"));
  lead(STORY.up + 150, "#231 is up: carts are saved per shopper. A reviewer is on it.");
  beat(STORY.merged, event("pr.merged", `X231 merged: ${REPO}#231`, { changeId: "X231", prNumber: 231, repo: REPO, workstreamId: ORDER }), task("completed", "T61"), task("completed", "T64"));
  lead(STORY.merged + 150, "#231 merged. The web and iPhone parts are on their way.");
  // What each agent does next, as it comes.
  for (const ms of new Set(AGENTS.flatMap((a) => a.doing.map(([from]) => from)))) if (ms > 0) send(ms, "live", live(ms));

  f.answer("chat_send", { text: request }, { message: message(FIRST, "human", request, "final", 0, { by: "laptop", clientRequestId: "showcase-1", delivery: "turn" }) });
  f.then("chat_send", { text: request }, { frames });
  // Reads after the chat's newest message, as the app makes once a message lands: nothing more.
  const state = { projectRef, needsYou: false, leadWorking: true, lastSeq: last, lastMessageAt: f.now };
  for (let after = 0; after <= last; after++) f.answer("chat_history", { projectRef, after }, { messages: [], moreBefore: after > 0, moreAfter: false, state });
  return f.settleAt(0);
};
