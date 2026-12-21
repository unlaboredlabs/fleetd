import { describe, expect, it } from "vitest";
import { bubbleActions, spokenText } from "./spoken";

describe("spokenText and bubbleActions", () => {
  it("fast-paths plain text bubbles with no code blocks or links", () => {
    const plain = "Looks good — ship that patch once CI finishes.";
    expect(bubbleActions(plain)).toEqual([]);
    expect(spokenText(plain)).toBe(plain);
    // Repeated reads return the same cached result cleanly.
    expect(bubbleActions(plain)).toEqual([]);
    expect(spokenText(plain)).toBe(plain);
  });

  it("extracts fenced code blocks and web links when present", () => {
    const md = "See [docs](https://fleetd.sh/docs) and run:\n```sh\nbun test\n```\nAlso https://example.com/status";
    const acts = bubbleActions(md);
    expect(acts).toEqual([
      { t: "open", label: "Open fleetd.sh", url: "https://fleetd.sh/docs" },
      { t: "open", label: "Open example.com", url: "https://example.com/status" },
      { t: "copy", label: "Copy Code", text: "bun test" },
    ]);
    expect(spokenText(md)).toContain("docs");
    expect(spokenText(md)).toContain("bun test");
  });
});
