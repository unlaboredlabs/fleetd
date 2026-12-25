// @vitest-environment happy-dom
// Every bar and point of a chart is named at a chat's width and a phone's: bars lie on their side when their names
// don't fit, a line's names turn, and only dates and numbers skip some.
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parseReportBlock, type ReportChart } from "../../../shared/reportBlocks";
import { domRoot } from "../../screens/dom.test-util";
import { ChartView } from "./ChartView";

const page = domRoot();
let width = 560;
beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => width);
});
afterEach(() => vi.restoreAllMocks());

const TOPICS = ["Where is my order", "Returns", "Wrong size sent", "Gift cards", "Invoice needed", "Discount code", "App crashes", "Other"];
const COUNTS = [67, 58, 52, 35, 30, 29, 24, 17];
const spec = (chart: string, x: readonly string[]): ReportChart => {
  const parsed = parseReportBlock("chart", JSON.stringify({ title: "November emails by topic", chart, x, series: [{ name: "Emails", values: x.map((_, i) => COUNTS[i % 8]) }] }));
  if (!parsed.ok || parsed.block.kind !== "chart") throw new Error("not a chart");
  return parsed.block;
};
/** The words the chart draws at `at` px, a name on more lines joined up. */
const drawn = (chart: ReportChart, at: number): string[] => {
  width = at;
  act(() => page.root.render(<ChartView chart={chart} />));
  return [...page.host.querySelectorAll("svg text")].map((t) => [...(t.children.length > 0 ? t.children : [t])].map((s) => s.textContent).join(" "));
};

it.each([
  ["bar", 560],
  ["bar", 300],
  ["line", 560],
  ["line", 300],
  ["area", 300],
])("names each %s at %i px", (kind, at) => {
  expect(drawn(spec(kind, TOPICS), at)).toEqual(expect.arrayContaining(TOPICS));
});

it("names two bars that share a name, and a bar whose name is long", () => {
  const long = "Parcel arrived open and part of the order was missing";
  const words = drawn(spec("bar", ["Refund", "Refund", long]), 300);
  expect(words.filter((w) => w === "Refund")).toHaveLength(2);
  expect(words).toContain(long);
});

it("keeps bars upright while their names fit, and over dates and hours, where some labels say the rest", () => {
  const upright = () => page.host.querySelector("[aria-label*='sideways']") === null;
  expect(drawn(spec("bar", ["Mon", "Tue", "Wed"]), 560)).toEqual(expect.arrayContaining(["Mon", "Tue", "Wed"]));
  expect(upright()).toBe(true);
  drawn(spec("bar", Array.from({ length: 30 }, (_, i) => `2026-11-${String(i + 1).padStart(2, "0")}`)), 300);
  expect(upright()).toBe(true);
  drawn(spec("bar", Array.from({ length: 24 }, (_, i) => `${String(i).padStart(2, "0")}:00`)), 300);
  expect(upright()).toBe(true);
});
