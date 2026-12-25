// Per-order request time (asking to done): shared pure computation, SQLite `metrics_get`, and `fleetd metrics` CLI.
// Proves the per-order figure differs honestly from per-change order-to-merged time when an order has several merges,
// no merges, stays open, is cancelled, or comes from an automation or scheduled check.
import { describe, expect, test } from "bun:test";
import { render as renderCliMetrics } from "../src/cli/metrics.ts";
import { stampClosed } from "../src/hub/chat/closed.ts";
import { chat } from "../src/hub/chat/index.ts";
import { setArchived } from "../src/hub/project_lead/store.ts";
import { setRequested } from "../src/hub/leads/requested.ts";
import { LeadRecords } from "../src/hub/leads/records.ts";
import {
  isAutomatedOrder,
  percentile,
  requestedOf,
  requestTime,
  type RequestOrderRow,
} from "../src/hub/metrics/compute.ts";
import { upsertMerge } from "../src/hub/metrics/store.ts";
import { metricsGet } from "../src/hub/metrics/tools.ts";
import { isoMs } from "../src/hub/store/time.ts";
import { caller, PROJECT, testHub } from "./hub-helpers.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const REPO = "github.com/acme/shop";

describe("shared requestTime compute", () => {
  test("splits human requests from automations and scheduled train checks", () => {
    expect(isAutomatedOrder({ channel: "app" })).toBe(false);
    expect(isAutomatedOrder({ channel: "mcp" })).toBe(false);
    expect(isAutomatedOrder({ channel: "lead" })).toBe(false);
    expect(isAutomatedOrder({ channel: "issue", by: "github:ada" })).toBe(false);
    expect(isAutomatedOrder({ channel: "train", by: "hub:train", clientRequestId: "train-label:acme/shop#9" })).toBe(false);

    expect(isAutomatedOrder({ channel: "automation", by: "automation:a1" })).toBe(true);
    expect(isAutomatedOrder({ channel: "app", automationRevision: "rev-3" })).toBe(true);
    expect(isAutomatedOrder({ channel: "app", by: "automation:cron-nightly" })).toBe(true);
    expect(isAutomatedOrder({ channel: "train", by: "hub:train", clientRequestId: "train-scheduled:acme/shop:101" })).toBe(true);
    expect(isAutomatedOrder({ channel: "train", by: "hub:train", clientRequestId: "train-fix:acme/shop:abc:ci" })).toBe(true);
    expect(isAutomatedOrder({ channel: "train", by: "hub:train", clientRequestId: "train-revert:acme/shop:abc" })).toBe(true);
    expect(isAutomatedOrder({ channel: "train", by: "hub:train" })).toBe(true);
  });

  test("requestedOf mirrors getRequested for stamped, lead, and submitted orders", () => {
    const tChat = Date.parse("2026-11-05T08:00:00Z");
    const tCreate = Date.parse("2026-11-05T08:05:00Z");
    const tSource = Date.parse("2026-11-05T07:50:00Z");
    expect(
      requestedOf({ requestedMs: tChat, requestedBasis: "chat", channel: "lead", createdAt: isoMs(tCreate), sourceAt: isoMs(tSource) }),
    ).toEqual({ requestedMs: tChat, requestedBasis: "chat" });
    expect(
      requestedOf({ requestedMs: null, requestedBasis: null, channel: "lead", createdAt: isoMs(tCreate), sourceAt: isoMs(tSource) }),
    ).toEqual({ requestedMs: tCreate, requestedBasis: "opened" });
    expect(
      requestedOf({ requestedMs: null, requestedBasis: null, channel: "app", createdAt: isoMs(tCreate), sourceAt: isoMs(tSource) }),
    ).toEqual({ requestedMs: tSource, requestedBasis: "source" });
  });

  test("keeps bot asks out of both periods and the open list, including when a bot has been archived", () => {
    const row = { channel: "lead", requestedMs: 1, hasBotAsk: true, state: "done", closedMs: 120 } as const;
    const out = requestTime([
      { ...row, workstreamId: "W1" },
      { ...row, workstreamId: "W2", closedMs: 80 },
      { ...row, workstreamId: "W3", state: "open" },
      { ...row, workstreamId: "W4", state: "open", botArchived: true },
      { ...row, workstreamId: "W5", state: "open", requestedMs: 201 },
      // A person started these orders before another bot's ask was folded in.
      { ...row, workstreamId: "W6", requestedBasis: "chat", closedMs: 151 },
      { ...row, workstreamId: "W7", hasStarter: true, requestedBasis: "opened", closedMs: 181 },
      { ...row, workstreamId: "W8", channel: "app", closedMs: 71 },
    ], { prevSince: 0, since: 100, until: 200 });
    expect(out).toMatchObject({
      done: 2, medianMs: 165, p90Ms: 180, fromOpened: 1,
      previousDone: 1, previousMedianMs: 70, previousP90Ms: 70,
      open: 0, openOrders: [], stopped: 1, betweenBots: 2,
    });
  });

  test("computes median, nearest-rank p90, previous comparison, open longest-first, and excludes stopped/automated", () => {
    const now = Date.parse("2026-11-15T12:00:00Z");
    const since = now - 7 * DAY;
    const prevSince = since - 7 * DAY;

    const durations = [10, 20, 30, 40, 50, 60, 70, 80, 90, 200].map((m) => m * MIN);
    const rows: RequestOrderRow[] = durations.map((d, i) => ({
      workstreamId: `W${i + 1}`,
      title: `Completed request ${i + 1}`,
      projectRef: PROJECT,
      state: "done",
      channel: i === 0 ? "lead" : "app",
      requestedMs: since + (i + 1) * HOUR,
      requestedBasis: i === 0 ? "opened" : "source",
      closedMs: since + (i + 1) * HOUR + d,
    }));

    // Previous period: 2 done orders (2h, 4h -> median 3h, p90 4h).
    rows.push(
      {
        workstreamId: "W20",
        title: "Prior fast",
        projectRef: PROJECT,
        state: "done",
        channel: "app",
        requestedMs: prevSince + DAY,
        requestedBasis: "source",
        closedMs: prevSince + DAY + 2 * HOUR,
      },
      {
        workstreamId: "W21",
        title: "Prior slow",
        projectRef: PROJECT,
        state: "done",
        channel: "app",
        requestedMs: prevSince + 2 * DAY,
        requestedBasis: "source",
        closedMs: prevSince + 2 * DAY + 4 * HOUR,
      },
    );

    // Open orders (one opened before `since`, one inside `[since, now)` -> longest open must come first).
    rows.push(
      {
        workstreamId: "W30",
        title: "Newer open request",
        projectRef: PROJECT,
        state: "open",
        channel: "app",
        requestedMs: now - 3 * HOUR,
        requestedBasis: "source",
      },
      {
        workstreamId: "W31",
        title: "Long-waiting open request",
        projectRef: PROJECT,
        state: "open",
        channel: "app",
        requestedMs: now - 10 * DAY,
        requestedBasis: "source",
      },
    );

    // Stopped + automated orders in the period (never timed, counted apart).
    rows.push(
      {
        workstreamId: "W40",
        title: "Cancelled experiment",
        projectRef: PROJECT,
        state: "stopped",
        channel: "app",
        requestedMs: since + DAY,
        requestedBasis: "source",
        closedMs: since + DAY + 15 * MIN,
      },
      {
        workstreamId: "W41",
        title: "Nightly check",
        projectRef: PROJECT,
        state: "done",
        channel: "automation",
        by: "automation:a1",
        automationRevision: "rev-1",
        requestedMs: since + DAY,
        requestedBasis: "source",
        closedMs: since + DAY + 5 * MIN,
      },
      {
        workstreamId: "W42",
        title: "Scheduled main check",
        projectRef: PROJECT,
        state: "open",
        channel: "train",
        by: "hub:train",
        clientRequestId: "train-scheduled:acme/shop:5",
        requestedMs: now - HOUR,
        requestedBasis: "source",
      },
    );

    const out = requestTime(rows, { since, until: now, prevSince, now, maxListed: 3 });
    expect(out.done).toBe(10);
    expect(out.fromOpened).toBe(1);
    expect(out.medianMs).toBe(55 * MIN);
    // Nearest-rank P90 over 10 values: ceil(0.9 * 10) = 9th value = 90m (same as compute.percentile).
    expect(out.p90Ms).toBe(percentile(durations, 0.9));
    expect(out.p90Ms).toBe(90 * MIN);
    expect(out.previousDone).toBe(2);
    expect(out.previousMedianMs).toBe(3 * HOUR);
    expect(out.previousP90Ms).toBe(4 * HOUR);
    expect(out.open).toBe(2);
    expect(out.oldestOpenMs).toBe(10 * DAY);
    expect(out.openOrders.map((o) => [o.workstreamId, o.durationMs])).toEqual([
      ["W31", 10 * DAY],
      ["W30", 3 * HOUR],
    ]);
    // Done list capped at maxListed (3), newest done first, while totals/percentiles still cover all 10.
    expect(out.doneOrders).toHaveLength(3);
    expect(out.doneOrders.map((o) => o.workstreamId)).toEqual(["W10", "W9", "W8"]);
    expect(out.stopped).toBe(1);
    expect(out.automated).toBe(2);
  });
});

describe("metrics_get hub integration & CLI", () => {
  test("separates bot asks, keeps connector requests and stops counting archived bots as open", async () => {
    const now = Date.parse("2026-11-15T12:00:00Z");
    const { hub, done } = testHub(now);
    try {
      const records = new LeadRecords(hub.db);
      const db = hub.db.conn;
      const create = (title: string) => records.workstreamCreate({
        projectRef: PROJECT, title, text: title, channel: "lead", by: "lead", at: isoMs(now - HOUR),
      }).workstream;
      const link = (id: string, from: string) => {
        const ask = db.query(`INSERT INTO project_asks (from_machine_id, from_project_id, to_machine_id, to_project_id, text, at_ms)
            VALUES (?, 'audit', ?, ?, 'Check invoices', ?)`).run(from, PROJECT.machineId, PROJECT.projectId, now - HOUR);
        db.query("INSERT INTO project_ask_orders (workstream_id, n) VALUES (?, ?)").run(id, ask.lastInsertRowid);
      };
      const audit = create("Check invoices");
      records.workstreamPut({ ...audit, state: "done", updatedAt: isoMs(now - MIN) });
      const invoice = create("Prepare the invoice");
      link(invoice.workstreamId, "");
      const read = () => metricsGet(hub, caller("admin", true), { since: isoMs(now - DAY), tz: "UTC" });
      expect((await read()).requests?.done).toBe(1);
      link(audit.workstreamId, "devbox");
      const out = await read();
      const cli = renderCliMetrics("Shop", 1, out, "UTC");
      expect(cli).toContain("1 between bots");
      expect(cli).toContain("opened ");
      const active = out.requests;
      setArchived(db, PROJECT, now);
      const archived = (await read()).requests;
      expect({ active, archived }).toMatchObject({
        active: { done: 0, betweenBots: 1, open: 1 },
        archived: { done: 0, betweenBots: 1, open: 0, openOrders: [], stopped: 1 },
      });
      expect(active?.openOrders[0]).toMatchObject({ title: invoice.title, requestedBasis: "opened", durationMs: HOUR });
    } finally {
      done();
    }
  });

  test("links to the person's message and starts the chat pill at the same time as Factory", async () => {
    const now = Date.parse("2026-11-15T12:00:00Z");
    const { hub, done } = testHub(now);
    try {
      const records = new LeadRecords(hub.db);
      const text = "Review the checkout";
      const asked = chat(hub).add(PROJECT, { author: "human", text, createdMs: now - HOUR, delivery: "queued" }).message;
      const { workstream } = records.workstreamCreate({
        projectRef: PROJECT, title: text, text, channel: "lead", by: "lead", at: isoMs(now - 5 * MIN),
      });
      setRequested(hub.db, workstream, { basis: "chat", atMs: now - HOUR });
      records.workstreamPut({ ...workstream, state: "done", updatedAt: isoMs(now - MIN) });
      const event = hub.db.conn.query("INSERT INTO events (created_ms, type, machine_id, data) VALUES (?, ?, ?, ?)");
      event.run(now - MIN, "workstream.done", PROJECT.machineId, JSON.stringify({
        projectId: PROJECT.projectId, data: { workstreamId: workstream.workstreamId },
      }));
      const reply = chat(hub).add(PROJECT, { author: "lead", text: "Reviewed.", source: "lead:lead:a", createdMs: now }).message;
      const ended = event.run(now, "thread.completed", PROJECT.machineId, JSON.stringify({ threadId: "lead" }));
      stampClosed(hub, PROJECT, "lead", Number(ended.lastInsertRowid));
      expect(chat(hub).byId(reply.messageId)?.closed?.ms).toBe(59 * MIN);
      const out = await metricsGet(hub, caller("admin", true), { projectRef: PROJECT, since: isoMs(now - DAY), tz: "UTC" });
      expect(out.requests?.doneOrders[0]).toMatchObject({ messageId: asked.messageId, durationMs: 59 * MIN });
    } finally {
      done();
    }
  });

  test("a bot's view names the orders other bots landed in the same repo, where the caller may read them", async () => {
    const now = Date.parse("2026-11-15T12:00:00Z");
    const { hub, done } = testHub(now);
    const records = new LeadRecords(hub.db);
    try {
      const bots = [["Port the checkout", PROJECT], ["Speed up the search", { ...PROJECT, projectId: "p2" }], ["Rotate the logs", { machineId: "other-devbox", projectId: "p3" }]] as const;
      bots.forEach(([title, projectRef], i) => {
        const { workstream } = records.workstreamCreate({
          projectRef, title, text: title, clientRequestId: `order:${i}`, channel: "app", by: "person:ada", at: isoMs(now - DAY),
        });
        upsertMerge(hub.db.conn, {
          repo: REPO, unitKey: `pr:${i + 1}`, prNumber: i + 1, title: `Part ${i + 1}`, route: "train", mergedMs: now - (i + 1) * MIN,
          workstreamId: workstream.workstreamId, ...projectRef, src: "train",
        });
      });
      const names = async (who: ReturnType<typeof caller>) =>
        (await metricsGet(hub, who, { projectRef: PROJECT, since: isoMs(now - 7 * DAY), tz: "UTC" })).merges.map((m) => m.workstreamTitle);
      expect(await names(caller("admin", true))).toEqual(["Port the checkout", "Speed up the search", "Rotate the logs"]);
      expect(await names({ ...caller("read", true), grants: [{ role: "read", machines: [PROJECT.machineId] }] })).toEqual(["Port the checkout", "Speed up the search", undefined]);
    } finally {
      done();
    }
  });

  test("per-order request time differs from per-change order-to-merged time and updates live", async () => {
    const now = Date.parse("2026-11-15T12:00:00Z");
    const since = now - 7 * DAY;
    const prevSince = since - 7 * DAY;
    const { hub, clock, done } = testHub(now);
    const records = new LeadRecords(hub.db);
    try {
      const insertOrder = (opts: {
        title: string;
        channel: "app" | "lead" | "automation" | "train";
        by: string;
        clientRequestId: string;
        automationRevision?: string;
        sourceAtMs: number;
        createdAtMs?: number;
        stampedRequested?: { atMs: number; basis: "source" | "chat" | "opened" };
        state: "open" | "done" | "stopped";
        closedAtMs?: number;
      }) => {
        const opened = records.workstreamCreate({
          projectRef: PROJECT,
          title: opts.title,
          text: opts.title,
          clientRequestId: opts.clientRequestId,
          ...(opts.automationRevision ? { automationRevision: opts.automationRevision } : {}),
          channel: opts.channel,
          by: opts.by,
          at: isoMs(opts.createdAtMs ?? opts.sourceAtMs),
        });
        if (opts.createdAtMs !== undefined && opts.createdAtMs !== opts.sourceAtMs) {
          records.workstreamPut({
            ...opened.workstream,
            source: { ...opened.workstream.source, at: isoMs(opts.sourceAtMs) },
          });
        }
        if (opts.stampedRequested) setRequested(hub.db, opened.workstream, opts.stampedRequested);
        if (opts.state !== "open") {
          records.workstreamPut({
            ...opened.workstream,
            state: opts.state,
            updatedAt: isoMs(opts.closedAtMs ?? opts.sourceAtMs),
          });
        }
        return opened.workstream;
      };

      // 1) One human order with THREE fast merges (10m, 20m, 30m), marked done much later (3h).
      // Per-change median is 20m (3 rows); per-order counts it ONCE at 3h!
      const wThree = insertOrder({
        title: "Ship checkout redesign",
        channel: "lead",
        by: "person:ada",
        clientRequestId: "order:three-merges",
        sourceAtMs: since + 2 * DAY,
        createdAtMs: since + 2 * DAY + 5 * MIN,
        stampedRequested: { atMs: since + 2 * DAY, basis: "chat" },
        state: "done",
        closedAtMs: since + 2 * DAY + 3 * HOUR,
      });
      for (const [idx, offsetMin] of [
        [1, 10],
        [2, 20],
        [3, 30],
      ] as const) {
        upsertMerge(hub.db.conn, {
          repo: REPO,
          unitKey: `pr:${idx}`,
          prNumber: idx,
          title: `Checkout part ${idx}`,
          route: "train",
          mergedMs: since + 2 * DAY + offsetMin * MIN,
          requestedMs: since + 2 * DAY,
          requestedBasis: "chat",
          workstreamId: wThree.workstreamId,
          machineId: PROJECT.machineId,
          projectId: PROJECT.projectId,
          src: "train",
        });
      }

      // 2) One human order with ZERO merges (research / question): asked 1h before done -> counts once at 1h.
      const wResearch = insertOrder({
        title: "Compare payment providers",
        channel: "app",
        by: "person:ada",
        clientRequestId: "order:no-pr-research",
        sourceAtMs: since + 4 * DAY,
        state: "done",
        closedAtMs: since + 4 * DAY + 1 * HOUR,
      });

      const imported = chat(hub).add(PROJECT, {
        author: "human", text: wResearch.title, history: "order", source: `order:${wResearch.workstreamId}`,
      }).message;

      // 3) One human order STILL OPEN (asked 3 days before now -> age 3d, never left out silently).
      const wOpen = insertOrder({
        title: "Investigate webhook retries",
        channel: "app",
        by: "person:ada",
        clientRequestId: "order:still-open",
        sourceAtMs: now - 3 * DAY,
        state: "open",
      });

      // 4) One CANCELLED (stopped) human order -> excluded from timing, counted apart.
      insertOrder({
        title: "Dropped migration idea",
        channel: "app",
        by: "person:ada",
        clientRequestId: "order:cancelled",
        sourceAtMs: since + 3 * DAY,
        state: "stopped",
        closedAtMs: since + 3 * DAY + 12 * MIN,
      });

      // 5) One AUTOMATION order -> excluded from human requests, counted apart.
      insertOrder({
        title: "Hourly staging health check",
        channel: "automation",
        by: "automation:health",
        clientRequestId: "automation:health:1",
        automationRevision: "rev-4",
        sourceAtMs: since + 5 * DAY,
        state: "done",
        closedAtMs: since + 5 * DAY + 2 * MIN,
      });

      // 6) Previous period human order (6h) so delta / previous comparison is populated.
      insertOrder({
        title: "Previous period billing fix",
        channel: "app",
        by: "person:ada",
        clientRequestId: "order:prev-period",
        sourceAtMs: prevSince + DAY,
        state: "done",
        closedAtMs: prevSince + DAY + 6 * HOUR,
      });

      const out = await metricsGet(hub, caller("admin", true), {
        projectRef: PROJECT,
        since: isoMs(since),
        tz: "UTC",
      });

      // Per-change order-to-merged sees only the 3 PRs from the first order (10m, 20m, 30m -> median 20m, p90 30m).
      expect(out.tiles.orderToMerged.n).toBe(3);
      expect(out.tiles.orderToMerged.medianMs).toBe(20 * MIN);
      expect(out.tiles.orderToMerged.p90Ms).toBe(30 * MIN);

      // Each landed change names its order: the PR's own title is another thing.
      expect(out.merges.map((m) => m.workstreamTitle)).toEqual(Array(3).fill("Ship checkout redesign"));

      // Per-order request time sees BOTH done human orders (1h research + 3h multi-merge -> median 2h, p90 3h).
      expect(out.requests).toBeDefined();
      const req = out.requests!;
      expect(req.done).toBe(2);
      expect(req.medianMs).toBe(2 * HOUR);
      expect(req.p90Ms).toBe(3 * HOUR);
      expect(req.previousDone).toBe(1);
      expect(req.previousMedianMs).toBe(6 * HOUR);
      expect(req.previousP90Ms).toBe(6 * HOUR);
      expect(req.open).toBe(1);
      expect(req.oldestOpenMs).toBe(3 * DAY);
      expect(req.stopped).toBe(1);
      expect(req.automated).toBe(1);
      expect(req.openOrders.map((o) => [o.workstreamId, o.title, o.durationMs])).toEqual([
        [wOpen.workstreamId, "Investigate webhook retries", 3 * DAY],
      ]);
      expect(req.doneOrders[0]?.messageId).toBe(imported.messageId);
      expect(req.doneOrders.map((o) => [o.workstreamId, o.title, o.durationMs])).toEqual([
        [wResearch.workstreamId, "Compare payment providers", 1 * HOUR],
        [wThree.workstreamId, "Ship checkout redesign", 3 * HOUR],
      ]);

      // CLI `fleetd metrics` prints request time, honest help text, open requests longest-first, and no internal W-ids.
      const cliText = renderCliMetrics("Shop", 7, out, "UTC");
      expect(cliText).toContain("request time");
      expect(cliText).toContain("2h");
      expect(cliText).toContain("p90 3h");
      expect(cliText).toContain("1 open");
      expect(cliText).toContain("1 cancelled");
      expect(cliText).toContain("1 automated apart");
      expect(cliText).toContain("counts until the lead marked it done");
      expect(cliText).toContain("Investigate webhook retries");
      expect(cliText).not.toMatch(/\bW[1-9][0-9]*\b/);

      // Cache invalidates when the open order is marked done (`workstreams` in historyVersion).
      clock.ms = now + 5 * MIN;
      records.workstreamPut({ ...wOpen, state: "done", updatedAt: isoMs(now + 2 * MIN) });
      const after = await metricsGet(hub, caller("admin", true), {
        projectRef: PROJECT,
        since: isoMs(since),
        tz: "UTC",
      });
      expect(after.requests?.open).toBe(0);
      expect(after.requests?.done).toBe(3);

      // Caller without read access to PROJECT.machineId sees no orders in fleet-wide view.
      const restricted: ReturnType<typeof caller> = {
        ...caller("read", true),
        grants: [{ role: "read", machines: ["other-devbox"] }],
      };
      const scopedOut = await metricsGet(hub, restricted, { since: isoMs(since), tz: "UTC" });
      expect(scopedOut.requests?.done).toBe(0);
      expect(scopedOut.requests?.open).toBe(0);
    } finally {
      done();
    }
  });
});
