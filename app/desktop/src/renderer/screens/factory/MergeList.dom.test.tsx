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
