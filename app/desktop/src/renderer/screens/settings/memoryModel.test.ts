import { describe, expect, it } from "vitest";
import type { MemoryFile } from "../../../shared/contracts";
import { entryText, LineGone, memoryLines, restoreLine, withLine } from "./memoryModel";

const file = (over: Partial<MemoryFile>): MemoryFile => ({ scope: "project", text: "", chars: 0, cap: 4000, notes: [], ...over });

describe("Settings → Bots → Instructions & memory", () => {

  it("edits one entry in place, keeping its bullet and the rest of the file as it was", () => {
    const text = "# Style\n- Concise.\n  * Nested one.\n- [deploys](deploys.md)\n";
    const [, concise, nested] = memoryLines(file({ text }));
    if (!concise || !nested) throw new Error("no lines");
    expect(withLine(text, "MEMORY.md", concise, "  Concise; state first.\n")).toBe("# Style\n- Concise; state first.\n  * Nested one.\n- [deploys](deploys.md)\n");
    expect(withLine(text, "MEMORY.md", nested, "Still nested.")).toBe("# Style\n- Concise.\n  * Still nested.\n- [deploys](deploys.md)\n");
    // A file saved with CRLF keeps its bullet and its line ending.
    const crlf = "- Concise.\r\n- No npm.\r\n";
    const [first] = memoryLines(file({ text: crlf }));
    if (!first) throw new Error("no line");
    expect(first.text).toBe("Concise.");
    expect(withLine(crlf, "user.md", first, "Short.")).toBe("- Short.\r\n- No npm.\r\n");
    // Typed with line breaks, it stays one line.
    expect(entryText("one\n two \n")).toBe("one two");
  });

  it("finds the entry where it moved, and refuses one that is gone rather than change another", () => {
    const line = { at: 0, raw: "- Concise." };
    // The lead added a line above it since the page read the file.
    expect(withLine("- New.\n- Concise.\n", "user.md", line, "Short.")).toBe("- New.\n- Short.\n");
    expect(() => withLine("- Something else.\n", "user.md", line, "Short.")).toThrow(LineGone);
    expect(() => withLine("- Something else.\n", "user.md", line, null)).toThrow("user.md changed since this was shown");
  });

  it("deletes an entry, and undo puts it back where it was", () => {
    const text = "- One.\n- Two.\n- Three.\n";
    const two = { at: 1, raw: "- Two." };
    const deleted = withLine(text, "user.md", two, null);
    expect(deleted).toBe("- One.\n- Three.\n");
    expect(restoreLine(deleted, two)).toBe(text);
    // Already back (another window undid it too): nothing changes.
    expect(restoreLine(text, two)).toBe(text);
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
