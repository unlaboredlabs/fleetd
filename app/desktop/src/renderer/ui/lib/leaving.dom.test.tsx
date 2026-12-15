// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { LEAVE_MS, leavers, useLeavers, withLeavers } from "./leaving";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Rows({ items }: { items: { id: string; activity: number }[] }) {
  return useLeavers(items, (item) => item.id)?.map(({ item, leaving }) => (
    <div key={item.id} data-leaving={leaving || undefined}>{item.id}:{item.activity}</div>
  ));
}

it("does not hold open gaps above live rows when another batch finishes", () => {
  const key = (id: string) => id;
  const remaining = ["live", "last"];
  const first = leavers(["one", "two", ...remaining], remaining, key);
  const second = leavers(remaining, ["live"], key, first);
  expect(withLeavers(["live"], second)).toEqual([
    { item: "live", leaving: false },
    { item: "last", leaving: true },
  ]);
});

it("drops faded rows on time while the remaining agents keep updating", () => {
  vi.useFakeTimers();
  const host = document.createElement("div");
  const root = createRoot(host);
  const update = (activity: number, ...ids: string[]) => act(() => root.render(<Rows items={ids.map((id) => ({ id, activity }))} />));
  try {
    update(0, "first", "second", "live");
    update(1, "live");
    for (const activity of [2, 3]) {
      act(() => { vi.advanceTimersByTime(65); });
      update(activity, "live");
    }
    expect(host.querySelectorAll("[data-leaving]")).toHaveLength(2);
    act(() => { vi.advanceTimersByTime(LEAVE_MS - 130); });
    expect(host.textContent).toBe("live:3");
    update(4, "live");
    expect(host.textContent).toBe("live:4");
  } finally {
    act(() => root.unmount());
    vi.useRealTimers();
  }
});
