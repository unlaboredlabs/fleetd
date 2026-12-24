// @vitest-environment happy-dom
// The breakdown as a person reads it: review and CI are rows of their own, the rows add up to the time in the title,
// and a click on one opens only its own steps.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { Breakdown } from "./Breakdown";
import type { Linked } from "./data";
import { fixtureAnswers } from "./fixture";
import { NO_NAMES } from "./format";
import type { TimeBreakdownOutput } from "./types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
let opened: { linked: Linked; ids: readonly number[] | undefined }[];
beforeEach(() => {
  opened = [];
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const show = (order: boolean) => {
  const data = fixtureAnswers()("time_breakdown", {
    scope: order ? { kind: "order", workstreamId: "W8" } : { kind: "fleet" },
    since: "2026-10-11T00:00:00.000Z",
    ...(order ? {} : { compare: { since: "2026-10-04T00:00:00.000Z", until: "2026-10-11T00:00:00.000Z" } }),
  }) as TimeBreakdownOutput;
  act(() =>
    root.render(<Breakdown data={data} order={order} missing={undefined} pathIds={new Map([["fixing" as never, [7]]])} names={NO_NAMES} onLinked={(linked, ids) => opened.push({ linked, ids })} />),
  );
  return data;
};
const rows = (table: string) => [...host.querySelectorAll<HTMLButtonElement>(`[aria-label^="${table} by"] button`)];
const row = (table: string, name: string) => {
  const found = rows(table).find((b) => b.getAttribute("aria-label")?.startsWith(name));
  if (found === undefined) throw new Error(`no "${name}" row in ${table}: ${rows(table).map((b) => b.getAttribute("aria-label")).join(" | ")}`);
  return found;
};

it("shows CI and review as separate rows, each opening only its own steps", () => {
  show(false);
  const table = "Agent time";
  act(() => row(table, "Being reviewed:").click());
  act(() => row(table, "Fixing what it found:").click());
  act(() => row(table, "CI:").click());
  expect(opened.map((o) => o.linked)).toEqual([
    { title: "Being reviewed", kinds: ["change.reviewing"] },
    { title: "Fixing what it found", kinds: ["change.fixing"] },
    { title: "CI", kinds: ["change.ci", "ci.check", "ci.queue"] },
  ]);
});

it("keeps a review from before the two were apart whole, and says so where the period before holds it", () => {
  show(false);
  const old = row("Agent time", "Review:");
  expect(old.textContent).toContain("older time, includes fixing what it found");
  act(() => old.click());
  expect(opened.map((o) => o.linked)).toEqual([{ title: "Review", kinds: ["change.review"] }]);
  act(() => root.render(null));
  show(true);
  expect(rows("Agent time").some((b) => b.getAttribute("aria-label")?.startsWith("Review"))).toBe(false);
});

it("splits the critical path the same way", () => {
  show(true);
  act(() => row("Critical path", "Fixing what it found on").click());
  expect(opened).toEqual([{ linked: { title: "Fixing what it found on the critical path", kinds: ["change.fixing"] }, ids: [7] }]);
  row("Critical path", "CI on");
});

it("shows Held changes as its own row apart from Waiting to merge", () => {
  const base = fixtureAnswers()("time_breakdown", {
    scope: { kind: "fleet" },
    since: "2026-10-11T00:00:00.000Z",
  }) as TimeBreakdownOutput;
  const heldMs = 90 * 60_000;
  const data: TimeBreakdownOutput = {
    ...base,
    agentMs: base.agentMs + heldMs,
    byCategory: base.byCategory.map((c) =>
      c.cat === "pipeline"
        ? { ...c, ms: c.ms + heldMs, n: c.n + 1, kinds: [...c.kinds, { kind: "change.held" as const, ms: heldMs, n: 1 }] }
        : c,
    ),
  };
  act(() =>
    root.render(<Breakdown data={data} order={false} missing={undefined} pathIds={new Map()} names={NO_NAMES} onLinked={(linked, ids) => opened.push({ linked, ids })} />),
  );
  act(() => row("Agent time", "Held changes:").click());
  act(() => row("Agent time", "Waiting to merge:").click());
  expect(opened.map((o) => o.linked)).toEqual([
    { title: "Held changes", kinds: ["change.held"] },
    { title: "Waiting to merge", kinds: ["change.queue", "change.rebase", "change.merge"] },
  ]);
});
