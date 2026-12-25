// @vitest-environment happy-dom
// MergeList virtualizes long merge tables inside Factory's scroll container so hundreds of rows stay off the DOM.
import { act, useRef } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { MetricsMerge } from "../../../shared/contracts";
import { UiProvider } from "../../ui";
import { click, domRoot, settle } from "../dom.test-util";
import { FIRST_ROWS, MERGE_VIRTUAL_OVER, MergeList } from "./MergeList";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const dom = domRoot();
afterEach(() => {
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

const makeMerges = (count: number): MetricsMerge[] =>
  Array.from({ length: count }, (_, i) => ({
    repo: "github.com/acme/storefront",
    prNumber: i + 1,
    title: `Change ${i + 1}`,
    route: "train",
    mergedAt: "2026-10-12T10:00:00.000Z",
    touches: 0,
  }));

function Harness({ merges }: { merges: readonly MetricsMerge[] }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  return (
    <UiProvider>
      <div ref={scrollRef} style={{ height: 800, overflow: "auto" }}>
        <MergeList
          merges={merges}
          total={merges.length}
          coverage={[]}
          sort={{ key: "date", desc: true }}
          onSort={() => undefined}
          onShowAll={() => undefined}
          orderTitle={() => undefined}
          orderHref={() => undefined}
          scrollRef={scrollRef}
        />
      </div>
    </UiProvider>
  );
}

it("virtualizes long merge tables on initial render and after expanding all rows", async () => {
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 1000, 46));
  const merges = makeMerges(FIRST_ROWS + 60);
  await act(async () => {
    dom.root.render(<Harness merges={merges} />);
    await Promise.resolve();
  });
  await settle();
  const initial = dom.host.querySelectorAll("tbody tr[data-index]").length;
  expect(initial).toBeGreaterThan(0);
  expect(initial).toBeLessThanOrEqual(MERGE_VIRTUAL_OVER);

  const showAll = [...dom.host.querySelectorAll("button")].find((b) => b.textContent.includes("Show all"));
  expect(showAll).toBeDefined();
  if (showAll !== undefined) await click(showAll);
  const expanded = dom.host.querySelectorAll("tbody tr[data-index]").length;
  expect(expanded).toBeGreaterThan(0);
  expect(expanded).toBeLessThanOrEqual(MERGE_VIRTUAL_OVER);
});

it("measures scrollMargin when scroller and virtualized rows mount in the same commit", async () => {
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.tagName === "TR" ? 54 : 800;
  });
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(8000);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return new DOMRect(0, this.tagName === "TR" ? 2200 : 0, 1000, this.tagName === "TR" ? 54 : 800);
  });
  const scrollRef: { current: HTMLDivElement | null } = { current: null };
  const merges = makeMerges(100);
  await act(async () => {
    dom.root.render(
      <UiProvider>
        <div ref={scrollRef} style={{ height: 800, overflow: "auto" }}>
          <MergeList
            merges={merges}
            total={100}
            coverage={[]}
            sort={{ key: "date", desc: true }}
            onSort={() => undefined}
            onShowAll={() => undefined}
            orderTitle={() => undefined}
            orderHref={() => undefined}
            scrollRef={scrollRef}
          />
        </div>
      </UiProvider>,
    );
    await Promise.resolve();
  });
  await settle();
  await act(async () => {
    if (scrollRef.current !== null) {
      scrollRef.current.scrollTop = 3900;
      scrollRef.current.dispatchEvent(new Event("scroll"));
    }
    await Promise.resolve();
  });
  const firstIdx = Number(dom.host.querySelector<HTMLElement>("tbody tr[data-index]")?.dataset.index);
  // With scrollMargin 2200 and scrollTop 3900, visible table starts around 1700px (~row 31), minus overscan 6 (~row 25-30).
  expect(firstIdx).toBeGreaterThanOrEqual(20);
  expect(firstIdx).toBeLessThanOrEqual(36);
});

it("names each merge's order, and gives every heading whole", async () => {
  const merges: MetricsMerge[] = [{ ...(makeMerges(1)[0] as MetricsMerge), workstreamId: "W30", workstreamTitle: "Fix the currency cache" }];
  await act(async () => {
    dom.root.render(<Harness merges={merges} />);
    await Promise.resolve();
  });
  await settle();
  const row = dom.host.querySelector("tbody tr:last-child")?.textContent;
  expect(row).toContain("Fix the currency cache");
  expect(row).not.toContain("An order");
  // Headings wrap; one cut short would be drawn in the truncating element.
  const heads = [...dom.host.querySelectorAll("thead button")];
  expect(heads.map((b) => b.textContent)).toContain("PR open to merged");
  expect(heads.every((b) => b.querySelector("span") === null)).toBe(true);
});
