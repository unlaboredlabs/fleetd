import { describe, expect, it } from "vitest";
import { parseInline } from "./markdown";

describe("parseInline", () => {

  it("keeps a link of another scheme as its text", () => {
    expect(parseInline("[tap](javascript:alert(1))")).toEqual([
      { t: "text", text: "tap" },
      { t: "text", text: ")" },
    ]);
  });
});
