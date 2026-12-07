// A lead's block that didn't show reads as its words, never its JSON: a table's rows, a checklist's items, a chart's
// labels and numbers, any other kind's text fields; nothing when its JSON doesn't parse.
import { describe, expect, it } from "vitest";
import { blockText } from "./blockText";

const json = (v: unknown) => JSON.stringify(v);

describe("blockText", () => {
  it("reads a table as its title, header and rows, a blank corner left out", () => {
    const table = { v: 1, kind: "table", title: "Test purge", columns: ["", "Before", "After"], rows: [["Tests", "4,120"], ["Flaky", "14", "2"]] };
    expect(blockText(json(table))).toBe("Test purge\nBefore · After\nTests · 4,120\nFlaky · 14 · 2");
  });

  it("reads a checklist as its items, each with its mark", () => {
    const list = { v: 1, kind: "checklist", items: [{ text: "Ship", done: true }, { text: "Announce", done: false }], extra: 1 };
    expect(blockText(json(list))).toBe("☑ Ship\n☐ Announce");
  });

  it("reads a chart as its labels and numbers, by series when there are several", () => {
    const chart = { v: 1, kind: "chart", chart: "bar", title: "PRs", unit: "PRs", x: ["Mon", "Tue"], series: [{ name: "Merged", values: [3, 5] }, { name: "Closed", values: [1] }] };
    expect(blockText(json(chart))).toBe("PRs\nMon: Merged 3 PRs, Closed 1 PRs\nTue: Merged 5 PRs");
  });

  it("reads any other kind as its text fields", () => {
    expect(blockText(json({ v: 1, kind: "ask", question: "Ship it?", options: ["Yes", "Not yet"], bogus: "x".repeat(400) }))).toBe(`Ship it?\nYes · Not yet\n${"x".repeat(299)}…`);
  });

  it("has nothing for JSON that doesn't parse or holds no words", () => {
    expect(blockText('{"v":1,"kind":"table",')).toBeUndefined();
    expect(blockText("[1, 2]")).toBeUndefined();
    expect(blockText(json({ v: 1, kind: "table" }))).toBeUndefined();
  });
});
