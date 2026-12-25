import { expect, it } from "vitest";
import { mergeLines } from "./mergeLines";

const FROM = "# Rules\n- One.\n- Two.\n- Three.\n";

it("keeps a line you typed and one added elsewhere, each in its place", () => {
  expect(mergeLines(FROM, "# Rules\n- One.\n- Mine.\n- Two.\n- Three.\n", `${FROM}- Theirs.\n`)).toBe("# Rules\n- One.\n- Mine.\n- Two.\n- Three.\n- Theirs.\n");
  expect(mergeLines("", "", "theirs")).toBe("theirs");
  expect(mergeLines("", "mine", "theirs")).toBe("theirs\nmine");
  expect(mergeLines("docs/**", "docs/**\n*.md", "docs/**\ntests")).toBe("docs/**\ntests\n*.md");
});

it("takes out what was taken out elsewhere, but not a line you changed", () => {
  expect(mergeLines(FROM, "# Rules\n- One, mine.\n- Two.\n- Three.\n", "# Rules\n- Three.\n")).toBe("# Rules\n- One, mine.\n- Three.\n");
});

it("keeps a line you both changed in both ways, and never brings back one you took out", () => {
  expect(mergeLines(FROM, "# Rules\n- One.\n- Two, mine.\n", "# Rules\n- One.\n- Two, theirs.\n- Three.\n")).toBe("# Rules\n- One.\n- Two, theirs.\n- Two, mine.\n");
});
