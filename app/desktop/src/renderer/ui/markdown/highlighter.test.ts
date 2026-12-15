import { describe, expect, it } from "vitest";
import { highlight } from "./highlighter";

describe("highlight", () => {
  it("leaves a very long line plain instead of freezing (50k chars took 3.6 s unbounded)", async () => {
    const line = `const blob = "${"x".repeat(90_000)}";`;
    const code = `const a = 1;\n${line}\nconst b = 2;`;
    const tokens = await highlight(code, "typescript");
    expect(tokens).toHaveLength(3);
    // The long line comes back as one plain token holding all of it; its neighbours are still coloured.
    expect(tokens?.[1]?.map((t) => t.content).join("")).toBe(line);
    expect(tokens?.[1]).toHaveLength(1);
    expect(tokens?.[0]?.length).toBeGreaterThan(1);
  });
});
