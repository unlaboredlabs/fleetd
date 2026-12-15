import { describe, expect, it } from "vitest";
import { LineGone, restoreLine, withLine } from "./memoryModel";

describe("Settings → Bots → Instructions & memory", () => {

  it("finds the entry where it moved, and refuses one that is gone rather than change another", () => {
    const line = { at: 0, raw: "- Concise." };
    // The lead added a line above it since the page read the file.
    expect(withLine("- New.\n- Concise.\n", "user.md", line, "Short.")).toBe("- New.\n- Short.\n");
    expect(() => withLine("- Something else.\n", "user.md", line, "Short.")).toThrow(LineGone);
    expect(() => withLine("- Something else.\n", "user.md", line, null)).toThrow("user.md changed since this was shown");
  });

  it("undoes into the file as it is now, and brings back a file its last entry emptied", () => {
    const only = { at: 0, raw: "- Staging first." };
    // The hub deletes an emptied file; undo writes it again.
    expect(withLine("- Staging first.\n", "deploys.md", only, null)).toBe("");
    expect(restoreLine("", only)).toBe("- Staging first.\n");
    // The lead remembered something after the delete: both stay.
    expect(restoreLine("- One.\n- Three.\n- Four.\n", { at: 1, raw: "- Two." })).toBe("- One.\n- Two.\n- Three.\n- Four.\n");
    // The file got shorter: the entry goes at the end.
    expect(restoreLine("- One.\n", { at: 5, raw: "- Six." })).toBe("- One.\n- Six.\n");
  });
});
