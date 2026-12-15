import { describe, expect, it } from "vitest";
import type { PrKey } from "../shell/routes";
import { machineCode, prLinks } from "./format";

const href = (pr: PrKey) => `#/prs/${pr.repo ?? "-"}/${String(pr.number)}`;
const linked = (md: string) => prLinks(machineCode(md), href);

describe("PR mentions in chat text", () => {
  it("keeps GitHub links external and PR numbers plain in Simple", () => {
    const url = "https://github.com/acme/shop/pull/42";
    const text = `[Review](${url}) or ${url} for PR #42`;
    expect(prLinks(machineCode(text), href, true)).toBe(text);
    expect(linked(text)).toContain("[Review](#/prs/acme/shop/42)");
  });

  it("link #N and PR #N to the bot's PR", () => {
    expect(linked("Opened #9 for it.")).toBe("Opened [#9](#/prs/-/9) for it.");
    expect(linked("PR #221 is up (and #222).")).toBe("[PR #221](#/prs/-/221) is up (and [#222](#/prs/-/222)).");
  });

  it("leave other # text as it is: code, words joined to it, entities, #0 and headings", () => {
    for (const md of ["Run `gh pr view #9` first.", "issue#9", "a/#9", "&#9;", "#0", "#9a", "## Next", "```\ngit log --grep #9\n```"]) {
      expect(linked(md)).toBe(machineCode(md));
    }
  });
});
