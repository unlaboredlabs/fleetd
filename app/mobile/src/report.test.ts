import { describe, expect, it } from "vitest";
import { liesDown, parseReportBlock, risingScale, shownLabels, SLANT_MAX, slantNames, textWidth, wrapName, type ReportChart } from "./report";

const TOPICS = ["Where is my order", "Returns", "Wrong size sent", "Gift cards", "Invoice needed", "Discount code", "App crashes", "Other"];
const spec = (chart: string, x: readonly string[]): ReportChart => {
  const parsed = parseReportBlock("chart", JSON.stringify({ chart, x, series: [{ name: "Emails", values: x.map((_, i) => 60 - i) }] }));
  if (!parsed.ok || parsed.block.kind !== "chart") throw new Error("not a chart");
  return parsed.block;
};
/** A chart's width in a chat bubble on a small phone. */
const PHONE = 290;
const wide = (s: string) => textWidth(s, 13);

describe("a chart's names on a phone", () => {
  it("lays bars on their side when their names don't fit, and leaves short ones up", () => {
    expect(liesDown(spec("bar", TOPICS), TOPICS, PHONE, 11)).toBe(true);
    expect(liesDown(spec("bar", ["Mon", "Tue", "Wed"]), ["Mon", "Tue", "Wed"], PHONE, 11)).toBe(false);
  });

  it("breaks a long name into lines with every word in them", () => {
    const name = "Parcel arrived open and part of the order was missing";
    const lines = wrapName(name, 106, wide);
    expect(lines.join(" ")).toBe(name);
    expect(lines.every((l) => wide(l) <= 106)).toBe(true);
    const word = wrapName("Rückversicherungsgesellschaft", 60, wide);
    expect(word.length).toBeGreaterThan(1);
    expect(word.join("")).toBe("Rückversicherungsgesellschaft");
  });

  it("turns a line's names so that every one shows, all inside the chart", () => {
    const widths = TOPICS.map((t) => textWidth(t, 11));
    const { left, drop, every } = slantNames(widths, 30, PHONE - 30);
    expect(every).toBe(1);
    widths.forEach((w, i) => expect(left + ((PHONE - 30 - left) * i) / 7 - w * Math.SQRT1_2).toBeGreaterThanOrEqual(-1));
    expect(drop).toBeGreaterThan(Math.max(...widths) * Math.SQRT1_2);
    expect(slantNames([900, 900], 30, 260).drop).toBeLessThan(SLANT_MAX);
  });

  it("skips only the labels of a scale", () => {
    expect(risingScale(["0", "10", "1,000"])).toBe(true);
    expect(risingScale(["08:00", "09:00", "10:30"])).toBe(true);
    expect(risingScale(TOPICS)).toBe(false);
    expect(risingScale(["1.2.0", "1.3.0"])).toBe(false);
    expect(risingScale(["3", "2", "1"])).toBe(false);
    expect(shownLabels(TOPICS, 250, 11, true).length).toBeLessThan(TOPICS.length);
  });
});
