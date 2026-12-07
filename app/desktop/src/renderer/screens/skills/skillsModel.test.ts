import { describe, expect, it } from "vitest";
import { body } from "./skillsModel";

describe("a bot's skills", () => {
  it("renders a SKILL.md without its frontmatter", () => {
    expect(body("---\nname: taxes\ndescription: File them.\n---\n\n# Taxes\n\n1. Log in.\n")).toBe("# Taxes\n\n1. Log in.\n");
    expect(body("# Just text\n")).toBe("# Just text\n");
  });
});
