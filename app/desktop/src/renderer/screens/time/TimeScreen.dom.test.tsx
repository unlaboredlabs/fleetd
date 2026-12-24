// @vitest-environment happy-dom
// Agent time loading, caching and refresh behaviour:
// 1. First load shows a static skeleton; Breakdown never waits for Insights, and main totals never wait for comparison.
// 2. Reopening (even minutes later) or returning to a seen filter shows the last numbers at once from queryClient and refreshes in place.
// 3. Switching to an unseen filter keeps the old numbers visible (dimmed) until the new ones arrive.
// 4. A picked role narrows the findings and every list of steps, or the screen says it couldn't.
// 5. A failed or timed-out refresh keeps the last numbers visible and offers Try again.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CallOutcome } from "../../../shared/hub";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { live, snapshot } from "../../src/data/fixtures.test-util";
import { UiProvider } from "../../ui";
import { TimeScreen } from "./TimeScreen";
import { FIXTURE_ORDER, fixtureAnswers } from "./fixture";
import type { Filters } from "./filters";
import type { Span, TimeBreakdownInput, TimeBreakdownOutput, TimeInsightsInput, TimeInsightsOutput, TimeSpansInput, TimeSpansOutput } from "./types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// Away from UTC, so a UTC day shown as the reader's own fails here.
vi.hoisted(() => {
  process.env["TZ"] = "America/Los_Angeles";
  vi.stubGlobal("fleetd", { platform: "linux", fixture: null });
});

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  window.localStorage.clear();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const settle = async () => {
  for (let i = 0; i < 6; i++) await act(() => new Promise((done) => setTimeout(done, 0)));
};

interface PendingCall {
  readonly tool: string;
  readonly input: unknown;
  readonly resolve: (outcome: CallOutcome) => void;
}

const makeBreakdown = (agentMs: number, wallMs = Math.round(agentMs * 0.6)): TimeBreakdownOutput => {
  const base = fixtureAnswers()("time_breakdown", {
    scope: { kind: "fleet" },
    since: "2026-10-11T00:00:00.000Z",
    filters: {},
  }) as TimeBreakdownOutput;
  return {
    ...base,
    wallMs,
    agentMs,
    byCategory: [
      {
        cat: "tools",
        ms: agentMs,
        n: 12,
        kinds: [{ kind: "tool.bash", ms: agentMs, n: 12 }],
      },
    ],
  };
};

const makeInsights = (msg: string): TimeInsightsOutput => ({
  insights: [
    {
      rule: "slow_commands",
      message: msg,
      numbers: [],
      spanIds: [],
    },
  ],
});

function createHarness() {
  const pending: PendingCall[] = [];
  const calls: { tool: string; input: unknown }[] = [];
  let send: Parameters<HubApi["subscribe"]>[0] = () => undefined;

  const api: HubApi = {
    call: (tool, input) => {
      calls.push({ tool, input });
      if (tool === "orders_board" || tool === "hub_info") {
        return Promise.resolve({ ok: true, output: tool === "orders_board" ? { orders: [] } : {} });
      }
      return new Promise<CallOutcome>((resolve) => {
        pending.push({ tool, input, resolve });
      });
    },
    subscribe: (l) => ((send = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };

  const layer = createDataLayer(api);

  const render = (opts: { open?: boolean; now?: number; initialFilters?: Filters; order?: string } = {}) => {
    const open = opts.open ?? true;
    act(() => {
      root.render(
        <UiProvider>
          <DataProvider layer={layer}>
            {open ? (
              <TimeScreen
                {...(opts.order === undefined ? {} : { order: opts.order })}
                {...(opts.now === undefined ? {} : { now: opts.now })}
                {...(opts.initialFilters === undefined ? {} : { initialFilters: opts.initialFilters })}
              />
            ) : null}
          </DataProvider>
        </UiProvider>,
      );
    });
  };

  const connect = async () => {
    act(() => {
      send(live());
      send(snapshot(1));
    });
    await settle();
  };

  const take = (tool: string, pred?: (input: unknown) => boolean): PendingCall => {
    const ix = pending.findIndex((p) => p.tool === tool && (pred === undefined || pred(p.input)));
    if (ix < 0) throw new Error(`no pending ${tool} call; pending: ${pending.map((p) => p.tool).join(", ")}`);
    const [call] = pending.splice(ix, 1);
    if (call === undefined) throw new Error(`missing pending ${tool} call`);
    return call;
  };

  const answer = async (call: PendingCall, output: unknown) => {
    act(() => call.resolve({ ok: true, output }));
    await settle();
  };

  const fail = async (call: PendingCall, code = "timeout") => {
    act(() => call.resolve({ ok: false, error: { code, message: code } }));
    await settle();
  };

  return { layer, pending, calls, render, connect, take, answer, fail };
}

const NOW_0 = Date.parse("2026-10-18T12:00:00.000Z");

it("shows static first-load skeleton, never blocks Breakdown on Insights or comparison, and fills comparison in place", async () => {
  const h = createHarness();
  h.render({ now: NOW_0, initialFilters: { range: "week", compare: true } });
  await h.connect();

  // First load ever shows the static loading skeleton.
  expect(host.querySelector('[data-screen="time.breakdown.loading"]')).not.toBeNull();
  // Breakdown and compare breakdown are in flight; Insights has NOT been asked yet.
  expect(h.pending.filter((p) => p.tool === "time_breakdown")).toHaveLength(2);
  expect(h.pending.filter((p) => p.tool === "time_insights")).toHaveLength(0);

  // Separate main and comparison calls: main has no `until`, compare has `until`, neither sends `compare`.
  const mainCall = h.take("time_breakdown", (i) => (i as TimeBreakdownInput).until === undefined);
  const cmpCall = h.take("time_breakdown", (i) => (i as TimeBreakdownInput).until !== undefined);
  expect((mainCall.input as TimeBreakdownInput).compare).toBeUndefined();
  expect((cmpCall.input as TimeBreakdownInput).compare).toBeUndefined();

  // Resolve ONLY main totals while comparison is still pending.
  await h.answer(mainCall, makeBreakdown(3 * 3_600_000, 2 * 3_600_000));

  // Main breakdown is already visible, with compare columns reserved and quiet Refreshing… in the tab bar.
  const screen = host.querySelector('[data-screen="time.breakdown"]');
  expect(screen).not.toBeNull();
  expect(screen?.textContent).toContain("3h");
  expect(screen?.textContent).toContain("before");
  expect(screen?.textContent).toContain("change");
  expect(screen?.textContent).toContain("Comparing with the period before…");
  expect(host.textContent).toContain("Refreshing…");

  // Insights starts only after main breakdown settled, and Breakdown did not wait for it.
  expect(h.pending.filter((p) => p.tool === "time_insights")).toHaveLength(1);

  // Now resolve the comparison call: before & change numbers appear in place, Refreshing… clears.
  await h.answer(cmpCall, makeBreakdown(2 * 3_600_000, 3_600_000));
  expect(screen?.textContent).toContain("Before: Oct 4, 05:00 to Oct 11, 05:00");
  expect(screen?.textContent).toContain("▲ 50%");
  expect(host.textContent).not.toContain("Refreshing…");
});

it("reopening minutes later shows the cached numbers at once from queryClient and refreshes in place", async () => {
  const h = createHarness();
  h.render({ now: NOW_0, initialFilters: { range: "week", compare: false } });
  await h.connect();

  await h.answer(h.take("time_breakdown"), makeBreakdown(4 * 3_600_000, 2 * 3_600_000));
  await h.answer(h.take("time_insights"), makeInsights("Old finding"));
  expect(host.textContent).toContain("4h");

  // Close Agent time, then reopen 5 minutes later (rolling `since` shifted by 5m).
  h.render({ open: false });
  await settle();
  h.render({ open: true, now: NOW_0 + 5 * 60_000, initialFilters: { range: "week", compare: false } });
  await settle();

  // Before the fresh request answers: cached 4h figures show immediately (NOT dimmed, NO skeleton) with quiet Refreshing…
  expect(host.querySelector('[data-screen="time.breakdown.loading"]')).toBeNull();
  const shown = host.querySelector('[data-screen="time.breakdown"]');
  expect(shown).not.toBeNull();
  expect(shown?.getAttribute("data-dimmed")).toBeNull();
  expect(shown?.textContent).toContain("4h");
  expect(host.textContent).toContain("Refreshing…");

  // Fresh answer arrives and replaces figures in place.
  await h.answer(h.take("time_breakdown"), makeBreakdown(5 * 3_600_000, 3 * 3_600_000));
  expect(host.querySelector('[data-screen="time.breakdown"]')?.textContent).toContain("5h");
  expect(host.textContent).not.toContain("Refreshing…");
});

it("keeps old numbers dimmed on an unseen filter and restores cached numbers crisply when returning to a seen filter", async () => {
  const h = createHarness();
  h.render({ now: NOW_0, initialFilters: { range: "week", compare: false } });
  await h.connect();

  await h.answer(h.take("time_breakdown"), makeBreakdown(4 * 3_600_000, 2 * 3_600_000));
  await h.answer(h.take("time_insights"), makeInsights("Week finding"));
  expect(host.textContent).toContain("4h");

  // Click the range button ("Last 7 days") and pick "Last 30 days".
  const rangeBtn = [...host.querySelectorAll("button")].find((b) => b.textContent.includes("Last 7 days"));
  expect(rangeBtn).toBeDefined();
  if (rangeBtn === undefined) throw new Error("missing Last 7 days button");
  act(() => {
    rangeBtn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
    rangeBtn.click();
  });
  await settle();
  const monthItem = [...document.querySelectorAll('[role="menuitemradio"]')].find((el) => el.textContent.includes("Last 30 days"));
  expect(monthItem).toBeDefined();
  act(() => {
    (monthItem as HTMLElement).click();
  });
  await settle();

  // While 30d is loading: 7d's 4h figures stay visible AND dimmed with quiet Refreshing…
  const dimmed = host.querySelector('[data-screen="time.breakdown"]');
  expect(dimmed).not.toBeNull();
  expect(dimmed?.getAttribute("data-dimmed")).toBe("true");
  expect(dimmed?.textContent).toContain("4h");
  expect(host.textContent).toContain("Refreshing…");

  // 30d lands → crisp 9h figures, no longer dimmed.
  await h.answer(h.take("time_breakdown"), makeBreakdown(9 * 3_600_000, 4 * 3_600_000));
  expect(host.querySelector('[data-screen="time.breakdown"]')?.getAttribute("data-dimmed")).toBeNull();
  expect(host.querySelector('[data-screen="time.breakdown"]')?.textContent).toContain("9h");

  // Switch back to Last 7 days: shows 7d's cached 4h figures immediately (NOT dimmed!).
  const monthBtn = [...host.querySelectorAll("button")].find((b) => b.textContent.includes("Last 30 days"));
  if (monthBtn === undefined) throw new Error("missing Last 30 days button");
  act(() => {
    monthBtn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
    monthBtn.click();
  });
  await settle();
  const weekItem = [...document.querySelectorAll('[role="menuitemradio"]')].find((el) => el.textContent.includes("Last 7 days"));
  act(() => {
    (weekItem as HTMLElement).click();
  });
  await settle();

  const back = host.querySelector('[data-screen="time.breakdown"]');
  expect(back?.getAttribute("data-dimmed")).toBeNull();
  expect(back?.textContent).toContain("4h");
});

it("keeps the last numbers on a failed or timed-out refresh and recovers on Try again", async () => {
  const h = createHarness();
  h.render({ now: NOW_0, initialFilters: { range: "week", compare: false } });
  await h.connect();

  await h.answer(h.take("time_breakdown"), makeBreakdown(4 * 3_600_000, 2 * 3_600_000));
  await h.answer(h.take("time_insights"), makeInsights("Initial"));

  // Reopen 5 minutes later and fail the refresh with a timeout.
  h.render({ open: false });
  await settle();
  h.render({ open: true, now: NOW_0 + 5 * 60_000, initialFilters: { range: "week", compare: false } });
  await settle();

  await h.fail(h.take("time_breakdown"), "timeout");

  // Cached 4h figures stay visible (no full-screen error wipe), and inline status offers Try again.
  expect(host.querySelector('[data-screen="time.breakdown.error"]')).toBeNull();
  expect(host.querySelector('[data-screen="time.breakdown"]')?.textContent).toContain("4h");
  expect(host.textContent).toContain("Showing last figures");
  expect(host.textContent).toContain("took too long");
  const retry = [...host.querySelectorAll("button")].find((b) => b.textContent === "Try again");
  expect(retry).toBeDefined();
  if (retry === undefined) throw new Error("missing Try again button");

  // Clicking Try again switches to Refreshing… and updates figures in place once it succeeds.
  act(() => retry.click());
  await settle();
  expect(host.textContent).toContain("Refreshing…");
  expect(host.textContent).not.toContain("Showing last figures");

  await h.answer(h.take("time_breakdown"), makeBreakdown(6 * 3_600_000, 3 * 3_600_000));
  expect(host.querySelector('[data-screen="time.breakdown"]')?.textContent).toContain("6h");
  expect(host.textContent).not.toContain("Refreshing…");
});

it("shows the full error screen with Try again when the very first load fails", async () => {
  const h = createHarness();
  h.render({ now: NOW_0, initialFilters: { range: "week", compare: false } });
  await h.connect();

  await h.fail(h.take("time_breakdown"), "timeout");
  expect(host.querySelector('[data-screen="time.breakdown.error"]')).not.toBeNull();
  expect(host.textContent).toContain("Try again");
});

it("keeps Insights cached on reopen and refreshes in place, and lets Insights load immediately when its tab is picked", async () => {
  const h = createHarness();
  h.render({ now: NOW_0, initialFilters: { range: "week", compare: false } });
  await h.connect();

  // Switch to Insights tab while breakdown is still pending: time_insights fires immediately without waiting for Breakdown.
  const insightsTab = [...host.querySelectorAll('[role="tab"]')].find((el) => el.textContent.includes("Insights")) as HTMLElement;
  expect(insightsTab).toBeDefined();
  act(() => {
    insightsTab.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    insightsTab.click();
  });
  await settle();
  expect(h.pending.filter((p) => p.tool === "time_insights")).toHaveLength(1);
  await h.answer(h.take("time_insights"), makeInsights("Slow build step"));
  await h.answer(h.take("time_breakdown"), makeBreakdown(4 * 3_600_000, 2 * 3_600_000));
  expect(host.textContent).toContain("Slow build step");

  // Reopen 5 minutes later and switch to Insights before refresh answers: cached finding shows at once with Refreshing…
  h.render({ open: false });
  await settle();
  h.render({ open: true, now: NOW_0 + 5 * 60_000, initialFilters: { range: "week", compare: false } });
  await settle();
  const insightsTab2 = [...host.querySelectorAll('[role="tab"]')].find((el) => el.textContent.includes("Insights")) as HTMLElement;
  act(() => {
    insightsTab2.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    insightsTab2.click();
  });
  await settle();
  expect(host.querySelector('[data-screen="time.insights"]')?.textContent).toContain("Slow build step");
  expect(host.textContent).toContain("Refreshing…");

  await h.answer(h.take("time_insights"), makeInsights("Updated slow build step"));
  expect(host.querySelector('[data-screen="time.insights"]')?.textContent).toContain("Updated slow build step");
});

const tabNamed = (name: string) => {
  const el = [...host.querySelectorAll<HTMLElement>('[role="tab"]')].find((x) => x.textContent.includes(name));
  if (el === undefined) throw new Error(`no ${name} tab`);
  return el;
};
const pickTab = async (name: string) => {
  act(() => {
    tabNamed(name).dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    tabNamed(name).click();
  });
  await settle();
};
const press = async (find: (b: HTMLButtonElement) => boolean) => {
  const b = [...document.querySelectorAll("button")].find(find);
  if (b === undefined) throw new Error("no such button");
  act(() => b.click());
  await settle();
};
const sheet = () => document.querySelector('[role="dialog"]')?.textContent ?? "";

const step = (id: number, startMs: number, over: Partial<Span> = {}): Span => ({
  id,
  kind: "tool.bash",
  cat: "tools",
  lane: "thread:devbox/t",
  status: "ok",
  label: "npm test",
  startMs,
  endMs: startMs + 60_000,
  ...over,
});
const answerOf = (spans: Span[], over: Partial<TimeSpansOutput> = {}): TimeSpansOutput => ({ spans, coverage: { complete: true, gaps: [] }, ...over });

it("asks for the picked role's findings and exactly the steps each one names", async () => {
  const h = createHarness();
  h.render({ now: NOW_0, initialFilters: { range: "week", compare: false, role: "reviewer" } });
  await h.connect();
  await pickTab("Insights");

  const asked = h.take("time_insights");
  expect(asked.input).toMatchObject({ filters: { role: "reviewer" } });
  const finding = { rule: "slow_commands", message: "`npm test` ran twice", numbers: [], spanIds: [4, 9] } as const;
  await h.answer(asked, { insights: [finding], role: "reviewer" });
  expect(host.textContent).not.toContain("every role");

  await press((b) => b.textContent === "Show 2 steps");
  const list = h.take("time_spans");
  expect(list.input).toMatchObject({ ids: [4, 9], filters: { role: "reviewer" } });
  // An older workspace answers with the whole rule: only the finding's own steps are listed.
  await h.answer(list, answerOf([step(4, 1_000), step(5, 2_000), step(9, 3_000)], { role: "reviewer" }));
  expect(sheet()).toContain("2 steps");
  expect(sheet()).not.toContain("every role");
});

it("lists a finding of the period before from that period, and the others from the picked one", async () => {
  const h = createHarness();
  h.render({ now: NOW_0, initialFilters: { range: "week", compare: true } });
  await h.connect();
  await pickTab("Insights");
  const asked = h.take("time_insights");
  const { since, compare } = asked.input as TimeInsightsInput;
  const finding = { rule: "repeat_no_change", message: "`npm test` ran again", numbers: [], compare: [] } as const;
  await h.answer(asked, { insights: [{ ...finding, spanIds: [4, 9], firedIn: "compare" }, { ...finding, spanIds: [12], firedIn: "both" }] });

  await press((b) => b.textContent === "Show 2 steps");
  const list = h.take("time_spans");
  expect(list.input).toMatchObject({ ids: [4, 9], since: compare?.since, until: compare?.until });
  await h.answer(list, answerOf([step(4, 1_000), step(9, 3_000)]));
  expect(sheet()).toContain("2 steps");

  await press((b) => b.textContent === "Show 1 step");
  const now = h.take("time_spans");
  expect(now.input).toMatchObject({ ids: [12], since });
  expect((now.input as TimeSpansInput).until).toBeUndefined();
});

it("says so when an older workspace sends every role's findings or steps", async () => {
  const h = createHarness();
  h.render({ now: NOW_0, initialFilters: { range: "week", compare: false, role: "reviewer" } });
  await h.connect();
  await pickTab("Insights");
  await h.answer(h.take("time_insights"), makeInsights("Every role's finding"));
  expect(host.textContent).toContain("They cover every role");

  await h.answer(h.take("time_breakdown"), makeBreakdown(3_600_000));
  await pickTab("Breakdown");
  await press((b) => b.getAttribute("aria-label")?.startsWith("Running commands:") === true);
  await h.answer(h.take("time_spans"), answerOf([step(1, 1_000)]));
  expect(sheet()).toContain("1 step. They cover every role");
});

it("asks for one command's runs by name, lists them as they happened, and says when there are more", async () => {
  // The list draws the rows that fit, and happy-dom lays nothing out.
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(400);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(600);
  const h = createHarness();
  h.render({ now: NOW_0, initialFilters: { range: "week", compare: false } });
  await h.connect();
  const b = makeBreakdown(3_600_000);
  await h.answer(h.take("time_breakdown"), b);

  const label = b.topCommands[0]?.label ?? "";
  await press((x) => x.textContent.startsWith(label));
  const list = h.take("time_spans");
  expect(list.input).toMatchObject({ rule: "slow_commands", label });
  expect((list.input as TimeSpansInput).filters).toBeUndefined();
  // The ids follow when each step was reported, not when it began.
  const late = NOW_0 - 3_600_000;
  await h.answer(list, answerOf([step(1, late + 600_000, { label }), step(2, late, { label })], { nextAfterId: 2 }));
  expect(sheet()).toContain("2 steps, the first of this period; it may have more");
  expect(sheet()).not.toContain("the first 500");
  // Their times, in the reader's zone.
  const text = sheet();
  expect(text.indexOf("04:00")).toBeGreaterThan(-1);
  expect(text.indexOf("04:00")).toBeLessThan(text.indexOf("04:10"));
});

/** The order's two first pages: the fixture's own steps, the second page asked for by its cursor. */
const pageOf = (input: unknown) => fixtureAnswers()("time_spans", { ...(input as TimeSpansInput), limit: 100 }) as TimeSpansOutput;

it("keeps the drawn timeline when reading more steps fails, and reads on with Try again", async () => {
  const h = createHarness();
  h.render({ now: NOW_0, order: FIXTURE_ORDER });
  await h.connect();
  const first = h.take("time_spans");
  await h.answer(first, pageOf(first.input));
  expect(host.querySelector('[data-screen="time.timeline"]')).not.toBeNull();

  await h.fail(h.take("time_spans"));
  expect(host.querySelector('[data-screen="time.timeline.error"]')).toBeNull();
  expect(host.querySelector('[data-screen="time.timeline"]')).not.toBeNull();
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Showing the steps read so far");

  await press((b) => b.textContent === "Try again");
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(h.pending.filter((p) => p.tool === "time_spans")).toHaveLength(1);
});

it("lights only the critical path's own steps, even when picked before they are read", async () => {
  const h = createHarness();
  h.render({ now: NOW_0, order: FIXTURE_ORDER });
  await h.connect();
  const breakdown = fixtureAnswers()("time_breakdown", { scope: { kind: "order", workstreamId: FIXTURE_ORDER }, since: "2026-10-11T00:00:00.000Z" }) as TimeBreakdownOutput;
  await h.answer(h.take("time_breakdown"), breakdown);
  await pickTab("Breakdown");
  await press((b) => b.getAttribute("aria-label")?.startsWith("Running commands on the critical path") === true);

  const all = fixtureAnswers()("time_spans", { scope: { kind: "order", workstreamId: FIXTURE_ORDER }, since: "2026-10-11T00:00:00.000Z", limit: 100_000 }) as TimeSpansOutput;
  await h.answer(h.take("time_spans"), all);
  const onPath = new Set(breakdown.criticalPath?.segments.flatMap((x) => (x.kind === "tool.bash" && x.spanId !== undefined ? [x.spanId] : [])));
  const commands = all.spans.filter((x) => x.kind === "tool.bash");
  expect(onPath.size).toBeGreaterThan(0);
  expect(onPath.size).toBeLessThan(commands.length);
  const lit = Number(/(\d+) spans? lit: Running commands on the critical path/u.exec(host.textContent)?.[1]);
  expect(lit).toBeGreaterThan(0);
  expect(lit).toBeLessThanOrEqual([...(breakdown.criticalPath?.segments ?? [])].filter((x) => x.spanId !== undefined).length);
  expect(lit).toBeLessThan(commands.length);
});
