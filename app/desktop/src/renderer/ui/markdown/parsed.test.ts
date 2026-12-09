
import { describe, expect, it } from "vitest";
import { parsedBlock } from "./MarkdownBody";

describe("parsedBlock", () => {

  it("keeps a block with fleetd-block chips apart from the same words a person wrote", () => {
    const md = "```fleetd-block\n{}\n```";
    expect(parsedBlock(md, true)).not.toBe(parsedBlock(md, false));
  });

  it("keeps a block with structured mentions apart from the same plain text without mentions", () => {
    const md = "Check with @Shop on this.";
    const plain = parsedBlock(md, false, true);
    const mentioned = parsedBlock(md, false, true, [{ kind: "bot", name: "Shop", href: "#/project/devbox/p_shop" }]);
    expect(mentioned).not.toBe(plain);
  });
});
