
import { describe, expect, it } from "vitest";
import { parsedBlock } from "./MarkdownBody";

describe("parsedBlock", () => {

  it("keeps a block with fleetd-block chips apart from the same words a person wrote", () => {
    const md = "```fleetd-block\n{}\n```";
    expect(parsedBlock(md, true)).not.toBe(parsedBlock(md, false));
  });
});
