// @vitest-environment happy-dom
// The Queue drill-down's list as read and drawn (data.ts useLinked, Sheets.tsx LinkedSheet): a wait the list says is
// still going on must be one the hub said so of since the list opened, and its length runs to where the hub counted it.
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDataLayer } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { domRoot, fakeHub, LIVE, settle, type Call } from "../dom.test-util";
import { projectSnapshot } from "../settings/projectPage.test-util";
import { openSpansTo, useLinked, type Linked } from "./data";
import { DEFAULT_FILTERS, queryOf, type TimeQuery } from "./filters";
import { NO_NAMES } from "./format";
import { LinkedSheet } from "./Sheets";
import type { Span } from "./types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

const MINUTE = Date.parse("2026-12-12T12:00:00.000Z"); // The screen's now, a whole minute.
const SLOT = "machine cap: 1 of 1 running on factory-a (set)";
const waiting: Span = { id: 7, kind: "queue.slot", cat: "queue", lane: "task:T7", taskId: "T7", startMs: MINUTE + 31_000, status: "ok", extra: { reason: SLOT } };
const started: Span = { ...waiting, endMs: MINUTE + 50_000 };

let spans: Span[] = [];
let calls: Call[] = [];
const dom = domRoot({
  before: () => {
    spans = [waiting];
    calls = [];
  },
});
// Only Date is faked: each read's time is set by the test, never waited for.
beforeEach(() => vi.useFakeTimers({ toFake: ["Date"], now: MINUTE + 43_000 }));
afterEach(() => vi.useRealTimers());
// happy-dom has no layout: the list's scroller is 400 px tall and a row 48 px, so its rows are drawn.
const heightOf = (el: Element) => (el.getAttribute("role") === "list" ? 400 : el instanceof HTMLElement && el.dataset["index"] !== undefined ? 48 : 0);
const realRect = HTMLElement.prototype.getBoundingClientRect.bind(HTMLElement.prototype);
beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const h = heightOf(this);
    return h ? new DOMRect(0, 0, 600, h) : realRect.call(this);
  });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: function (this: HTMLElement) { return heightOf(this); } });
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 600 });
});
vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);

function List({ query, linked, local, localReadMs }: { query: TimeQuery; linked: Linked | undefined; local: readonly Span[]; localReadMs: number | undefined }) {
  const list = useLinked(query, linked, local, localReadMs);
  return (
    <LinkedSheet
      title={linked?.title}
      answer={list.answer}
      names={NO_NAMES}
      nowMs={MINUTE}
      asOfMs={list.answer?.ok === true ? openSpansTo(query, list.readMs, MINUTE) : undefined}
      onClose={() => undefined}
      onSpan={() => undefined}
    />
  );
}

const fleet = queryOf(DEFAULT_FILTERS, undefined, MINUTE);
const queue = (openedMs: number): Linked => ({ title: "Queue", kinds: ["queue.slot"], openedMs });

const mount = () => {
  const { hub, push } = fakeHub((tool) => {
    if (tool === "time_spans") return Promise.resolve({ ok: true, output: { spans: spans.slice() } });
    return Promise.resolve({ ok: true, output: {} });
  }, calls);
  const layer = createDataLayer(hub);
  let linkedUp = false;
  const show = async (query: TimeQuery, linked: Linked | undefined, local: readonly Span[] = [], localReadMs?: number) => {
    await dom.render(
      <UiProvider>
        <DataProvider layer={layer}>
          <List query={query} linked={linked} local={local} localReadMs={localReadMs} />
        </DataProvider>
      </UiProvider>,
    );
    if (!linkedUp) {
      // The app reads only over a live, fresh link, which it hears of once mounted.
      linkedUp = true;
      await act(async () => {
        push(LIVE);
        push(projectSnapshot({}, 1, new Date(MINUTE).toISOString()));
        await Promise.resolve();
      });
    }
    await settle();
    await settle();
  };
  return show;
};

const listed = () => document.body.textContent;
const spanReads = () => calls.filter((c) => c.tool === "time_spans").length;

it("reads the list again when reopened after the wait ended, rather than calling the old answer still waiting", async () => {
  const show = mount();
  await show(fleet, queue(MINUTE + 43_000));
  expect(listed()).toContain("12s");
  expect(listed()).toContain("still waiting");
  await show(fleet, undefined);
  spans = [started]; // The task started; the hub closed its wait, and no event told this read.
  vi.setSystemTime(MINUTE + 55_000);
  await show(fleet, queue(MINUTE + 55_000));
  expect(spanReads()).toBe(2);
  expect(listed()).toContain("19s");
  expect(listed()).not.toContain("still waiting");
});

it("measures an order's lit waits to when its spans were read, not to the screen's minute", async () => {
  const show = mount();
  await show(queryOf(DEFAULT_FILTERS, "W1", MINUTE), { title: "Queue", ids: new Set([waiting.id]) }, [waiting], MINUTE + 43_000);
  expect(spanReads()).toBe(0);
  expect(listed()).toContain("12s");
  expect(listed()).not.toContain("0ms");
});

it("cuts an open wait at a past range's end, as the hub does, not at when it answered", async () => {
  const show = mount();
  const past = queryOf({ range: "custom", compare: false, custom: { since: MINUTE - 300_000, until: MINUTE + 41_000 } }, undefined, MINUTE + 600_000);
  vi.setSystemTime(MINUTE + 600_000);
  await show(past, queue(MINUTE + 600_000));
  expect(listed()).toContain("10s");
  expect(listed()).toContain("still waiting");
});

it("runs an open wait only to when the hub answered while the range's end is still to come", async () => {
  const show = mount();
  const ahead = queryOf({ range: "custom", compare: false, custom: { since: MINUTE - 60_000, until: MINUTE + 3_600_000 } }, undefined, MINUTE);
  await show(ahead, queue(MINUTE + 43_000));
  expect(listed()).toContain("12s");
  expect(listed()).not.toContain("59m");
});
