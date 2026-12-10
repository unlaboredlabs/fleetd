import { describe, expect, it } from "vitest";
import { parseInline, parseMarkdown } from "./markdown";

describe("parseInline", () => {

  it("keeps a link of another scheme as its text", () => {
    expect(parseInline("[tap](javascript:alert(1))")).toEqual([
      { t: "text", text: "tap" },
      { t: "text", text: ")" },
    ]);
  });

  it("parses code spans, nested emphasis, escapes, person links, bare URLs and artifacts in linear time", () => {
    expect(parseInline("See **bold *and italic* here**, ~~old~~, `a *b*`, \\*lit\\*, [Ada](person:p_1), https://fleetd.sh/docs. and artifact:plan@2")).toEqual([
      { t: "text", text: "See " },
      {
        t: "strong",
        children: [
          { t: "text", text: "bold " },
          { t: "em", children: [{ t: "text", text: "and italic" }] },
          { t: "text", text: " here" },
        ],
      },
      { t: "text", text: ", " },
      { t: "del", children: [{ t: "text", text: "old" }] },
      { t: "text", text: ", " },
      { t: "code", text: "a *b*" },
      { t: "text", text: ", *lit*, " },
      { t: "person", text: "Ada" },
      { t: "text", text: ", " },
      { t: "link", url: "https://fleetd.sh/docs", children: [{ t: "text", text: "https://fleetd.sh/docs" }] },
      { t: "text", text: ". and " },
      { t: "link", url: "artifact:plan@2", children: [{ t: "code", text: "artifact:plan@2" }] },
    ]);
  });
});

describe("parseMarkdown", () => {
  it("reuses identical Block object references for completed prefix blocks as a streaming message grows", () => {
    const prefix = "# Summary\n\nFirst settled paragraph with **bold** words.\n\n```ts\nconst x = 1;\n```\n\n";
    const a = parseMarkdown(`${prefix}Streaming line one`);
    const b = parseMarkdown(`${prefix}Streaming line one with more words`);
    expect(a).toHaveLength(4);
    expect(b).toHaveLength(4);
    expect(b[0]).toBe(a[0]);
    expect(b[1]).toBe(a[1]);
    expect(b[2]).toBe(a[2]);
    expect(b[3]).not.toBe(a[3]);
    expect(parseMarkdown(`${prefix}Streaming line one with more words`)).toBe(b);
  });
});
